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


def empty_recording_etag(revision: str | None) -> str:
    return f'"empty-{revision or "none"}"'


def make_clip_etag(revision: str | None, token: str | None = None) -> str:
    return f'"{revision or "none"}-{token or uuid4().hex[:16]}"'


def etag_matches(if_match: str | None, current_etag: str) -> bool:
    if if_match is None:
        return True
    raw = if_match.strip()
    if not raw:
        return False
    if raw == "*":
        return True
    candidates = [part.strip() for part in raw.split(",") if part.strip()]
    return current_etag in candidates


class RecordingStore:
    def __init__(self):
        self._lock = Lock()
        self._clips: OrderedDict[RecordingKey, tuple[str, bytes, str, Timer]] = OrderedDict()

    def put(
        self,
        key: RecordingKey,
        media_type: str,
        audio: bytes,
        etag: str | None = None,
        *,
        replace_key: RecordingKey | None = None,
    ) -> str:
        def expire():
            with self._lock:
                clip = self._clips.get(key)
                if clip is not None and clip[3] is timer:
                    self._clips.pop(key)

        clip_etag = etag or make_clip_etag(key[1])
        timer = Timer(TTL, expire)
        timer.daemon = True
        with self._lock:
            self._delete(key)
            excluded = 1 if replace_key is not None and replace_key in self._clips else 0
            while len(self._clips) - excluded >= MAX_CLIPS:
                evict_key = next((k for k in self._clips if k != replace_key), None)
                if evict_key is None:
                    break
                self._delete(evict_key)
            self._clips[key] = media_type, audio, clip_etag, timer
            timer.start()
        return clip_etag

    def replace(
        self,
        old_key: RecordingKey,
        new_key: RecordingKey,
        media_type: str,
        audio: bytes,
        etag: str | None = None,
    ) -> str:
        def expire():
            with self._lock:
                clip = self._clips.get(new_key)
                if clip is not None and clip[3] is timer:
                    self._clips.pop(new_key)

        clip_etag = etag or make_clip_etag(new_key[1])
        timer = Timer(TTL, expire)
        timer.daemon = True
        with self._lock:
            self._delete(old_key)
            self._delete(new_key)
            while len(self._clips) >= MAX_CLIPS:
                _, (_, _, _, oldest) = self._clips.popitem(last=False)
                oldest.cancel()
            self._clips[new_key] = media_type, audio, clip_etag, timer
            timer.start()
        return clip_etag

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        clip = self.get_with_etag(key)
        if clip is None:
            return None
        return clip[0], clip[1]

    def get_with_etag(self, key: RecordingKey) -> tuple[str, bytes, str] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1], clip[2]

    def etag_for(self, key: RecordingKey) -> str:
        with self._lock:
            clip = self._clips.get(key)
            if clip is not None:
                return clip[2]
            return empty_recording_etag(key[1])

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

    def delete(self, key: RecordingKey):
        with self._lock:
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
