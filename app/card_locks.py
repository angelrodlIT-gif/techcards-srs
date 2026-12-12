"""In-process per-card locks for spoken-clip use and the writes that supersede a clip.

Replaying a spoken clip and sending it to a transcriber hold the card's lock until
the bytes have been handed off, and hold no database write lock meanwhile. Writes
that delete a card or rotate its spoken revision take the same lock before they
commit, but never wait for it while holding the database write lock. In this
process such a write therefore commits only after the clip is no longer in use,
and a slow transcriber never makes writes to other cards wait.

These locks only order requests served by one process. See docs/SPOKEN_DRILLS.md
for what PostgreSQL adds across workers and what SQLite cannot.
"""

from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from threading import Lock
from time import monotonic

from fastapi import HTTPException
from sqlalchemy import ColumnElement, select
from sqlalchemy.orm import Session

from app.db import lock_personal_write
from app.models import Card

# Longest wait for a card in use: the transcriber's 30-second limit plus a margin.
CARD_LOCK_TIMEOUT = 35.0


class CardLocks:
    def __init__(self):
        self._guard = Lock()
        self._locks: dict[int, list] = {}

    def _checkout(self, card_id: int) -> Lock:
        with self._guard:
            entry = self._locks.setdefault(card_id, [Lock(), 0])
            entry[1] += 1
            return entry[0]

    def _checkin(self, card_id: int) -> None:
        with self._guard:
            entry = self._locks[card_id]
            entry[1] -= 1
            if entry[1] == 0:
                del self._locks[card_id]

    def acquire(self, card_ids: Iterable[int], timeout: float) -> bool:
        """Take all locks of ``card_ids`` within ``timeout`` (0: never wait), or none."""
        deadline = monotonic() + timeout
        taken: list[int] = []
        # A fixed order keeps requests that wait for several cards from deadlocking.
        for card_id in sorted(set(card_ids)):
            lock = self._checkout(card_id)
            if not lock.acquire(timeout=max(0.0, deadline - monotonic())):
                self._checkin(card_id)
                self.release(taken)
                return False
            taken.append(card_id)
        return True

    def release(self, card_ids: Iterable[int]) -> None:
        for card_id in card_ids:
            with self._guard:
                lock = self._locks[card_id][0]
            lock.release()
            self._checkin(card_id)

    @contextmanager
    def hold(self, card_ids: Iterable[int]) -> Iterator[None]:
        """Hold the locks of ``card_ids``; raise 503 if they stay busy past the timeout."""
        card_ids = set(card_ids)
        if not self.acquire(card_ids, CARD_LOCK_TIMEOUT):
            raise HTTPException(503, "Card is busy. Retry in a moment.")
        try:
            yield
        finally:
            self.release(card_ids)


card_locks = CardLocks()


@contextmanager
def card_write(db: Session, cards: ColumnElement[bool] | None) -> Iterator[None]:
    """Take the database write lock and the locks of the cards a write may change.

    ``cards`` selects every card the write can delete or whose spoken revision it can
    rotate (``None`` when it touches no card). The database write lock still comes
    first, as for every personal-data write. Under it, the card locks are only tried
    without waiting. If one is busy (a replay or transcription of that card is
    running), the transaction is rolled back, the card locks are awaited with no
    database lock held, and the write starts over. A slow transcription therefore
    never holds up writes to other cards. The caller commits inside the block; on an
    exception it is rolled back before the card locks are released.
    """
    if cards is None:
        lock_personal_write(db)
        yield
        return
    held: set[int] = set()
    try:
        while True:
            lock_personal_write(db)
            while True:
                card_ids = set(db.scalars(select(Card.id).where(cards)))
                missing = card_ids - held
                if not missing:
                    try:
                        yield
                    except BaseException:
                        db.rollback()
                        raise
                    return
                if not card_locks.acquire(missing, timeout=0):
                    break
                held |= missing
            db.rollback()
            card_locks.release(held)
            held = set()
            if not card_locks.acquire(card_ids, CARD_LOCK_TIMEOUT):
                raise HTTPException(503, "Card is busy. Retry in a moment.")
            held = card_ids
    finally:
        card_locks.release(held)
