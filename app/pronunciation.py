import re
from collections import OrderedDict
from threading import Lock, Timer
from uuid import uuid4

from fastapi import HTTPException, Request

from app.models import Card
from app.schemas import PronunciationCompareInput, PronunciationCompareOut

MAX_BYTES = 512 * 1024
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
RecordingKey = tuple[int, str | None]


class PreconditionFailedError(Exception):
    """Raised when an If-Match or If-None-Match precondition does not match."""


def format_etag(revision: str | None, take_id: str | None = None) -> str:
    rev = revision or "none"
    tag = take_id or "none"
    return f'"{rev}:{tag}"'


def _parse_etag_header(header: str) -> list[str]:
    return [token.strip() for token in header.split(",") if token.strip()]


def _matches_preconditions(
    current_etag: str,
    exists: bool,
    *,
    if_match: str | None = None,
    if_none_match: str | None = None,
) -> bool:
    if if_match is not None:
        tokens = _parse_etag_header(if_match)
        if "*" in tokens:
            if not exists:
                return False
        elif current_etag not in tokens:
            return False
    if if_none_match is not None:
        tokens = _parse_etag_header(if_none_match)
        if "*" in tokens:
            if exists:
                return False
        elif current_etag in tokens:
            return False
    return True


class RecordingStore:
    def __init__(self):
        self._lock = Lock()
        self._clips: OrderedDict[RecordingKey, tuple[str, bytes, str, Timer]] = OrderedDict()

    def current_etag(self, key: RecordingKey) -> str:
        with self._lock:
            clip = self._clips.get(key)
            return clip[2] if clip is not None else format_etag(key[1], None)

    def matches(
        self,
        key: RecordingKey,
        *,
        if_match: str | None = None,
        if_none_match: str | None = None,
    ) -> bool:
        with self._lock:
            clip = self._clips.get(key)
            exists = clip is not None
            etag = clip[2] if exists else format_etag(key[1], None)
            return _matches_preconditions(
                etag, exists, if_match=if_match, if_none_match=if_none_match
            )

    def put(
        self,
        key: RecordingKey,
        media_type: str,
        audio: bytes,
        *,
        if_match: str | None = None,
        if_none_match: str | None = None,
    ) -> str:
        def expire():
            with self._lock:
                clip = self._clips.get(key)
                if clip is not None and clip[3] is timer:
                    self._clips.pop(key)

        etag = format_etag(key[1], uuid4().hex)
        timer = Timer(TTL, expire)
        timer.daemon = True
        with self._lock:
            existing = self._clips.get(key)
            exists = existing is not None
            current = existing[2] if exists else format_etag(key[1], None)
            if not _matches_preconditions(
                current, exists, if_match=if_match, if_none_match=if_none_match
            ):
                raise PreconditionFailedError("Recording state changed; reload before retrying")
            if existing is not None:
                # Replace in place atomically under self._lock so capacity is never
                # exceeded and no unrelated clip can be evicted by interleaved inserts.
                existing[3].cancel()
                self._clips[key] = (media_type, audio, etag, timer)
                self._clips.move_to_end(key)
            else:
                while len(self._clips) >= MAX_CLIPS:
                    _, (_, _, _, oldest) = self._clips.popitem(last=False)
                    oldest.cancel()
                self._clips[key] = (media_type, audio, etag, timer)
            timer.start()
        return etag

    def get_with_etag(self, key: RecordingKey) -> tuple[str, bytes, str] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1], clip[2]

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        clip = self.get_with_etag(key)
        if clip is None:
            return None
        return clip[0], clip[1]

    def snapshot(self, keys: set[RecordingKey]) -> dict[RecordingKey, tuple[str, bytes]]:
        with self._lock:
            return {
                key: (media_type, audio)
                for key, (media_type, audio, _, _) in self._clips.items()
                if key in keys
            }

    def _delete(self, key: RecordingKey):
        clip = self._clips.pop(key, None)
        if clip is not None:
            clip[3].cancel()

    def delete(self, key: RecordingKey, *, if_match: str | None = None) -> None:
        with self._lock:
            if if_match is not None:
                existing = self._clips.get(key)
                exists = existing is not None
                current = existing[2] if exists else format_etag(key[1], None)
                if not _matches_preconditions(current, exists, if_match=if_match):
                    raise PreconditionFailedError("Recording state changed; reload before deleting")
            self._delete(key)

    def clear(self):
        with self._lock:
            for _, _, _, timer in self._clips.values():
                timer.cancel()
            self._clips.clear()


recordings = RecordingStore()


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
