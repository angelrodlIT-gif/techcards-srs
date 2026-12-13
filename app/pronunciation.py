import re
from collections import OrderedDict
from threading import Lock, Timer

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Card
from app.schemas import MAX_LISTENING_CHARS, PronunciationCompareInput, PronunciationCompareOut

MAX_BYTES = 512 * 1024
# Each RecordingStore keeps its own queue, so this limit applies per clip kind.
MAX_CLIPS = 32
TTL = 3600
MEDIA_TYPES = {"audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4"}
PROXY_HEADERS = frozenset(
    {
        "forwarded",
        "via",
        "x-real-ip",
        "cf-connecting-ip",
        "cf-connecting-ipv6",
        "true-client-ip",
        "x-client-ip",
        "x-cluster-client-ip",
        "fastly-client-ip",
    }
)
PRONUNCIATION_KINDS = frozenset(
    {"pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"}
)
RecordingKey = tuple[int, str]
Clip = tuple[str, bytes]


def same_revision(stored: str | None, expected: str | None) -> bool:
    """True only for the same non-NULL revision: NULL never identifies a clip.

    Revision columns are NOT NULL, so this only guards against a NULL written by
    hand: it can never make a card re-created with a reused ID match a deleted one.
    """
    return expected is not None and stored == expected


class RecordingStore:
    def __init__(self):
        self._lock = Lock()
        self._clips: OrderedDict[RecordingKey, tuple[str, bytes, Timer]] = OrderedDict()

    def put(self, key: RecordingKey, media_type: str, audio: bytes):
        def expire():
            with self._lock:
                clip = self._clips.get(key)
                if clip is not None and clip[2] is timer:
                    self._clips.pop(key)

        timer = Timer(TTL, expire)
        timer.daemon = True
        with self._lock:
            self._delete(key)
            if len(self._clips) == MAX_CLIPS:
                _, (_, _, oldest) = self._clips.popitem(last=False)
                oldest.cancel()
            self._clips[key] = media_type, audio, timer
            timer.start()

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        if key[1] is None:
            return None
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1]

    def snapshot(self, keys: set[RecordingKey]) -> dict[RecordingKey, tuple[str, bytes]]:
        with self._lock:
            return {
                key: (media_type, audio)
                for key, (media_type, audio, _) in self._clips.items()
                if key in keys and key[1] is not None
            }

    def _delete(self, key: RecordingKey):
        clip = self._clips.pop(key, None)
        if clip is not None:
            clip[2].cancel()

    def delete(self, key: RecordingKey):
        with self._lock:
            self._delete(key)

    def clear(self):
        with self._lock:
            for _, _, timer in self._clips.values():
                timer.cancel()
            self._clips.clear()


# Pronunciation and spoken-drill clips use separate stores: each has its own
# 32-clip eviction queue, so uploads of one kind never evict clips of the other.
recordings = RecordingStore()
spoken_recordings = RecordingStore()


def reread_card(bind, card_id: int, *columns):
    """Read one card row in a transaction that ends before this returns; None if it is gone.

    Used to revalidate a cached clip right before its bytes leave the process. The read
    sees every change committed before it starts, in any worker, and no lock outlives it.
    """
    with Session(bind) as db:
        try:
            return db.execute(select(*columns).where(Card.id == card_id)).one_or_none()
        finally:
            db.rollback()


def pronunciation_eligible(kind: str, back: str) -> bool:
    return kind in PRONUNCIATION_KINDS and 1 <= len(back) <= MAX_LISTENING_CHARS


def current_pronunciation_clip(bind, key: RecordingKey, clip: Clip | None):
    """Return the card row and ``clip`` only if the clip is still the card's current one.

    The pronunciation counterpart of ``app.spoken.current_spoken_clip``, used by replay
    and the personal-data export as the last step before the bytes leave the process.
    The caller captures the clip first; the row is reread after that, in a transaction
    that ends before this returns. Clips are cached under the random, never reused
    pronunciation revision, so a row that still has ``key``'s revision proves the
    captured bytes are current.

    Raises 404 ``Card not found`` if the row is gone (possibly deleted by another worker
    whose cache cleanup never reaches this one) and 404 ``Recording not found`` if the
    revision changed, the card is no longer eligible or no clip was captured.
    """
    row = reread_card(bind, key[0], Card.pronunciation_revision, Card.kind, Card.back)
    if row is None:
        raise HTTPException(404, "Card not found")
    if (
        not same_revision(row.pronunciation_revision, key[1])
        or not pronunciation_eligible(row.kind, row.back)
        or clip is None
    ):
        raise HTTPException(404, "Recording not found")
    return row, clip


def require_loopback(request: Request, detail: str, *, gateway: str | None = None) -> None:
    if (
        request.client is None
        or request.client.host not in {"127.0.0.1", "::1", gateway}
        or request.url.hostname not in {"127.0.0.1", "::1", "localhost"}
        or any(
            name.lower() in PROXY_HEADERS or name.lower().startswith("x-forwarded-")
            for name in request.headers
        )
    ):
        raise HTTPException(403, detail)


def comparison(card: Card, payload: PronunciationCompareInput, has_recording: bool):
    if payload.microphone_available and not has_recording and not payload.spoken_transcript:
        raise HTTPException(409, "Record an attempt or provide a transcript to compare")
    reference = dict.fromkeys(re.findall(r"[\w']+", card.back.casefold()))
    spoken = dict.fromkeys(re.findall(r"[\w']+", (payload.spoken_transcript or "").casefold()))
    notes = ["Stress the words that carry meaning. Pause between clauses."]
    if card.explanation:
        notes.append(card.explanation)
    if payload.learner_notes:
        notes.append(payload.learner_notes)
    status = "microphone_denied_fallback"
    if payload.microphone_available:
        status = "recorded" if has_recording else "transcript_only"
    return PronunciationCompareOut(
        card_id=card.id,
        deck_id=card.deck_id,
        kind=card.kind,
        reference_text=card.back,
        card_explanation=card.explanation,
        has_recording=has_recording,
        recording_status=status,
        matched_terms=[word for word in reference if word in spoken],
        missing_terms=[word for word in reference if word not in spoken] if spoken else [],
        extra_terms=[word for word in spoken if word not in reference],
        intelligibility_focus="Listen for clear content words and natural phrase breaks.",
        pronunciation_notes=notes,
        workflow_steps=["Listen", "Shadow", "Record or repeat aloud", "Compare and self-grade"],
        evaluation_disclaimer="Term matching uses your transcript. Audio is for self-review.",
    )
