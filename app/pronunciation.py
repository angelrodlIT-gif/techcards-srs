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


def format_etag(revision: str | None, clip_version: str | None = None) -> str:
    return f'"{revision or ""}:{clip_version or "none"}"'


def etag_matches(if_match: str | None, current_etag: str) -> bool:
    if if_match is None:
        return True
    raw = if_match.strip()
    if not raw:
        return False
    if raw == "*":
        return True
    for part in raw.split(","):
        token = part.strip()
        if token == current_etag and not token.startswith("W/"):
            return True
    return False


class PreconditionFailed(Exception):
    def __init__(self, etag: str):
        super().__init__("Recording precondition failed")
        self.etag = etag


class RecordingStore:
    def __init__(self, max_clips: int | None = None):
        self._lock = Lock()
        self._max_clips = max_clips
        self._clips: OrderedDict[RecordingKey, tuple[str, bytes, Timer, str]] = OrderedDict()

    def _capacity(self) -> int:
        return MAX_CLIPS if self._max_clips is None else self._max_clips

    def put(
        self,
        key: RecordingKey,
        media_type: str,
        audio: bytes,
        *,
        replace_key: RecordingKey | None = None,
        if_match: str | None = None,
    ) -> str:
        def expire():
            with self._lock:
                clip = self._clips.get(key)
                if clip is not None and clip[2] is timer:
                    self._clips.pop(key)

        timer = Timer(TTL, expire)
        timer.daemon = True
        version = uuid4().hex
        with self._lock:
            check_key = replace_key if replace_key is not None else key
            existing = self._clips.get(check_key)
            current = format_etag(check_key[1], existing[3] if existing is not None else None)
            if not etag_matches(if_match, current):
                raise PreconditionFailed(current)
            if replace_key is not None and replace_key != key:
                self._delete(replace_key)
            self._delete(key)
            capacity = self._capacity()
            while len(self._clips) >= capacity:
                _, (_, _, oldest, _) = self._clips.popitem(last=False)
                oldest.cancel()
            self._clips[key] = media_type, audio, timer, version
            timer.start()
            return format_etag(key[1], version)

    def current_etag(self, key: RecordingKey) -> str:
        with self._lock:
            clip = self._clips.get(key)
            return format_etag(key[1], clip[3] if clip is not None else None)

    def matches(self, key: RecordingKey, if_match: str | None) -> tuple[bool, str]:
        with self._lock:
            clip = self._clips.get(key)
            current = format_etag(key[1], clip[3] if clip is not None else None)
            return etag_matches(if_match, current), current

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1]

    def get_with_etag(self, key: RecordingKey) -> tuple[str, bytes, str] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1], format_etag(key[1], clip[3])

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
            clip[2].cancel()

    def delete(self, key: RecordingKey):
        with self._lock:
            self._delete(key)

    def clear(self):
        with self._lock:
            for _, _, timer, _ in self._clips.values():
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
