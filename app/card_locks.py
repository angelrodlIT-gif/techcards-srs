"""Per-card locks for spoken-clip use and the writes that supersede a clip.

Replaying a spoken clip and sending it to a transcriber hold the card's lock until
the bytes have been handed off, and hold no database write lock meanwhile. Writes
that delete a card or rotate its spoken revision take the same lock before they
commit, but never wait for it while holding the database write lock. Such a write
therefore commits only after the clip is no longer in use, and a slow transcriber
never makes writes to other cards wait.

Each card lock is an in-process lock and, on a SQLite file database, also a POSIX
record lock on the card's byte in a lock file next to the database, so worker
processes on the same host are ordered too. On PostgreSQL, workers are ordered by
row locks instead: spoken-clip use holds ``FOR SHARE`` on the card row, and
``card_write`` waits for the row without holding the database write lock. See
docs/SPOKEN_DRILLS.md for the guarantees.
"""

import errno
import fcntl
import os
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from threading import Lock
from time import monotonic, sleep

from fastapi import HTTPException
from sqlalchemy import ColumnElement, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.db import lock_personal_write
from app.models import Card

# Longest wait for a card in use: the transcriber's 30-second limit plus a margin.
CARD_LOCK_TIMEOUT = 35.0
# How often a busy cross-process lock is retried.
FILE_LOCK_POLL_SECONDS = 0.01
BUSY = "Card is busy. Retry in a moment."


def card_lock_path(db: Session) -> str | None:
    """The cross-process lock file of a SQLite file database, else None.

    An in-memory SQLite database is private to one process, and PostgreSQL orders
    workers with row locks, so neither needs a lock file.
    """
    url = db.get_bind().url
    if url.get_backend_name() != "sqlite":
        return None
    database = url.database or ""
    if database in {"", ":memory:"} or url.query.get("mode") == "memory":
        return None
    if database.startswith("file:"):
        database = database[len("file:") :].split("?", 1)[0]
    return f"{os.path.abspath(database)}.card-locks"


class CardLocks:
    def __init__(self):
        self._guard = Lock()
        self._locks: dict[int, list] = {}
        # Lock file path -> [descriptor, users]. A descriptor is closed only when this
        # process holds no record lock in it, because closing any descriptor of a file
        # drops all of the process's record locks on that file.
        self._files: dict[str, list] = {}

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

    def _open(self, path: str) -> int:
        with self._guard:
            entry = self._files.get(path)
            if entry is None:
                entry = self._files[path] = [os.open(path, os.O_RDWR | os.O_CREAT, 0o600), 0]
            entry[1] += 1
            return entry[0]

    def _close(self, path: str) -> None:
        with self._guard:
            entry = self._files[path]
            entry[1] -= 1
            if entry[1] == 0:
                del self._files[path]
                os.close(entry[0])

    @staticmethod
    def _try_record(fd: int, card_id: int) -> bool:
        try:
            fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB, 1, card_id)
        except OSError as exc:
            if exc.errno in {errno.EACCES, errno.EAGAIN}:
                return False
            raise
        return True

    def _lock_record(self, path: str, card_id: int, deadline: float) -> bool:
        # The card's in-process lock is held, so no other thread of this process uses
        # this byte: POSIX record locks belong to the process, not to the thread.
        fd = self._open(path)
        try:
            while not self._try_record(fd, card_id):
                remaining = deadline - monotonic()
                if remaining <= 0:
                    self._close(path)
                    return False
                sleep(min(FILE_LOCK_POLL_SECONDS, remaining))
        except BaseException:
            self._close(path)
            raise
        return True

    def _unlock_record(self, path: str, card_id: int) -> None:
        with self._guard:
            fd = self._files[path][0]
        fcntl.lockf(fd, fcntl.LOCK_UN, 1, card_id)
        self._close(path)

    def acquire(self, card_ids: Iterable[int], timeout: float, path: str | None = None) -> bool:
        """Take all locks of ``card_ids`` within ``timeout`` (0: never wait), or none.

        With ``path``, each card is also locked across processes in that lock file.
        """
        deadline = monotonic() + timeout
        taken: list[int] = []
        # A fixed order keeps requests that wait for several cards from deadlocking.
        for card_id in sorted(set(card_ids)):
            lock = self._checkout(card_id)
            if not lock.acquire(timeout=max(0.0, deadline - monotonic())):
                self._checkin(card_id)
                self.release(taken, path)
                return False
            try:
                locked = path is None or self._lock_record(path, card_id, deadline)
            except BaseException:
                lock.release()
                self._checkin(card_id)
                self.release(taken, path)
                raise
            if not locked:
                lock.release()
                self._checkin(card_id)
                self.release(taken, path)
                return False
            taken.append(card_id)
        return True

    def release(self, card_ids: Iterable[int], path: str | None = None) -> None:
        for card_id in card_ids:
            if path is not None:
                self._unlock_record(path, card_id)
            with self._guard:
                lock = self._locks[card_id][0]
            lock.release()
            self._checkin(card_id)

    @contextmanager
    def hold(self, card_ids: Iterable[int], path: str | None = None) -> Iterator[None]:
        """Hold the locks of ``card_ids``; raise 503 if they stay busy past the timeout."""
        card_ids = set(card_ids)
        if not self.acquire(card_ids, CARD_LOCK_TIMEOUT, path):
            raise HTTPException(503, BUSY)
        try:
            yield
        finally:
            self.release(card_ids, path)


card_locks = CardLocks()


def is_lock_timeout(exc: OperationalError) -> bool:
    # PostgreSQL's lock_not_available: a NOWAIT lock or a lock_timeout expired.
    return getattr(exc.orig, "sqlstate", None) == "55P03"


def bound_lock_waits(db: Session, seconds: float) -> None:
    """Limit each PostgreSQL lock wait of the current transaction to ``seconds``."""
    db.execute(text(f"SET LOCAL lock_timeout = {max(1, int(seconds * 1000))}"))


def wait_for_card_rows(db: Session, cards: ColumnElement[bool], deadline: float) -> None:
    """Wait, holding no other lock, until no transaction holds the selected card rows.

    Raise 503 if they stay locked past ``deadline``. The row locks are released at
    once; the caller starts its write over.
    """
    try:
        bound_lock_waits(db, deadline - monotonic())
        db.execute(select(Card.id).where(cards).with_for_update())
    except OperationalError as exc:
        db.rollback()
        if is_lock_timeout(exc):
            raise HTTPException(503, BUSY) from exc
        raise
    db.rollback()


@contextmanager
def card_write(db: Session, cards: ColumnElement[bool] | None) -> Iterator[None]:
    """Take the database write lock and the locks of the cards a write may change.

    ``cards`` selects every card the write can delete or whose spoken revision it can
    rotate (``None`` when it touches no card). The database write lock still comes
    first, as for every personal-data write. Under it, nothing ever waits for a card
    in use: on PostgreSQL the card rows are locked ``NOWAIT``, and the card locks are
    only tried. If any is busy (a replay or transcription of that card is running),
    the transaction is rolled back, the busy rows or card locks are awaited with no
    database write lock held, and the write starts over. A slow transcription
    therefore never holds up writes to other cards. All of these waits end after
    ``CARD_LOCK_TIMEOUT`` with 503; on PostgreSQL, so does any single lock wait of
    the write itself. The caller commits inside the block; on an exception it is
    rolled back before the card locks are released.
    """
    if cards is None:
        lock_personal_write(db)
        yield
        return
    postgres = db.get_bind().dialect.name == "postgresql"
    path = card_lock_path(db)
    deadline = monotonic() + CARD_LOCK_TIMEOUT
    held: set[int] = set()
    try:
        while True:
            lock_personal_write(db)
            query = select(Card.id).where(cards)
            try:
                if postgres:
                    bound_lock_waits(db, CARD_LOCK_TIMEOUT)
                    query = query.with_for_update(nowait=True)
                card_ids = set(db.scalars(query))
            except OperationalError as exc:
                db.rollback()
                if not (postgres and is_lock_timeout(exc)):
                    raise
                # Another worker is using or changing one of the cards. Wait for its
                # row without holding the database write lock, then start over.
                wait_for_card_rows(db, cards, deadline)
                continue
            missing = card_ids - held
            if missing and not card_locks.acquire(missing, 0, path):
                db.rollback()
                card_locks.release(held, path)
                held = set()
                if not card_locks.acquire(card_ids, max(0.0, deadline - monotonic()), path):
                    raise HTTPException(503, BUSY)
                held = card_ids
                continue
            held |= missing
            try:
                yield
            except OperationalError as exc:
                db.rollback()
                if postgres and is_lock_timeout(exc):
                    raise HTTPException(503, BUSY) from exc
                raise
            except BaseException:
                db.rollback()
                raise
            return
    finally:
        card_locks.release(held, path)
