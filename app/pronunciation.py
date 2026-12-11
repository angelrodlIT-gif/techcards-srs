import math
import re
import time
from collections import OrderedDict
from dataclasses import dataclass
from threading import Lock, Timer
from uuid import uuid4

from fastapi import HTTPException, Request

from app.models import Card
from app.schemas import PronunciationCompareInput, PronunciationCompareOut

MAX_BYTES = 512 * 1024
MAX_CLIPS = 32
MAX_WITHDRAWN_TAKES = 512
TTL = 3600
MEDIA_TYPES = {"audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4"}
TAKE_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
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


@dataclass(frozen=True)
class ClipEntry:
    media_type: str
    audio: bytes
    take_id: str
    etag: str
    timer: Timer
    expires_at: float = 0.0

    def expires_in_seconds(self) -> int:
        # Round down so clients always drop the clip no later than the server does.
        return max(0, math.floor(self.expires_at - time.monotonic()))


def format_etag(revision: str | None, take_id: str | None) -> str:
    # Occupied slots are '"<rev>:<take>"'. The empty slot uses '#', which TAKE_ID_RE never
    # accepts, so no accepted take id (e.g. "none") can share the empty-slot ETag.
    rev = revision or "0"
    if take_id is None:
        return f'"{rev}#empty"'
    return f'"{rev}:{take_id}"'


def parse_take_id(raw: str | None) -> str | None:
    if raw is None:
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if not TAKE_ID_RE.match(cleaned):
        raise HTTPException(422, "Invalid pronunciation take id")
    return cleaned


def etag_matches(header_value: str | None, current_etag: str, *, has_clip: bool) -> bool:
    if header_value is None:
        return True
    tokens = [part.strip() for part in header_value.split(",") if part.strip()]
    if not tokens:
        return False
    target = current_etag[2:] if current_etag.startswith("W/") else current_etag
    for token in tokens:
        if token == "*":
            if has_clip:
                return True
            continue
        normalized = token[2:] if token.startswith("W/") else token
        if normalized == target:
            return True
    return False


class RecordingStore:
    def __init__(self):
        self._lock = Lock()
        self._clips: OrderedDict[RecordingKey, ClipEntry] = OrderedDict()
        self._withdrawn_takes: OrderedDict[tuple[int, str], None] = OrderedDict()

    def _record_withdrawn_locked(self, card_id: int, take_id: str) -> None:
        marker = (card_id, take_id)
        if marker in self._withdrawn_takes:
            self._withdrawn_takes.move_to_end(marker)
            return
        while len(self._withdrawn_takes) >= MAX_WITHDRAWN_TAKES:
            self._withdrawn_takes.popitem(last=False)
        self._withdrawn_takes[marker] = None

    def withdraw_take(self, card_id: int, take_id: str) -> None:
        with self._lock:
            self._record_withdrawn_locked(card_id, take_id)

    def is_take_withdrawn(self, card_id: int, take_id: str) -> bool:
        with self._lock:
            return (card_id, take_id) in self._withdrawn_takes

    def put(
        self,
        key: RecordingKey,
        media_type: str,
        audio: bytes,
        *,
        take_id: str | None = None,
        if_match: str | None = None,
        if_none_match: str | None = None,
        replace_key: RecordingKey | None = None,
    ) -> ClipEntry:
        card_id, revision = key
        resolved_take_id = take_id or uuid4().hex

        def expire():
            with self._lock:
                clip = self._clips.get(key)
                if clip is not None and clip.timer is timer:
                    self._clips.pop(key)

        timer = Timer(TTL, expire)
        timer.daemon = True
        with self._lock:
            if (card_id, resolved_take_id) in self._withdrawn_takes:
                raise HTTPException(409, "Recording take was withdrawn")
            existing = self._clips.get(key)
            has_clip = existing is not None
            current_etag = existing.etag if existing is not None else format_etag(revision, None)
            if if_match is not None and not etag_matches(if_match, current_etag, has_clip=has_clip):
                raise HTTPException(
                    412,
                    "Recording changed; refresh before retrying",
                    headers={"ETag": current_etag, "Cache-Control": "no-store"},
                )
            if if_none_match is not None:
                if if_none_match.strip() == "*":
                    if has_clip:
                        raise HTTPException(
                            412,
                            "Recording already exists",
                            headers={"ETag": current_etag, "Cache-Control": "no-store"},
                        )
                elif etag_matches(if_none_match, current_etag, has_clip=has_clip):
                    raise HTTPException(
                        412,
                        "Recording matches If-None-Match",
                        headers={"ETag": current_etag, "Cache-Control": "no-store"},
                    )
            if replace_key is not None and replace_key != key:
                self._delete(replace_key)
            self._delete(key)
            while len(self._clips) >= MAX_CLIPS:
                _, oldest = self._clips.popitem(last=False)
                oldest.timer.cancel()
            entry = ClipEntry(
                media_type=media_type,
                audio=audio,
                take_id=resolved_take_id,
                etag=format_etag(revision, resolved_take_id),
                timer=timer,
                expires_at=time.monotonic() + TTL,
            )
            self._clips[key] = entry
            timer.start()
            return entry

    def get_entry(self, key: RecordingKey) -> ClipEntry | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            if clip.expires_at and time.monotonic() >= clip.expires_at:
                # The expiry timer may run late; never serve a clip past its TTL.
                self._delete(key)
                return None
            self._clips.move_to_end(key)
            return clip

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        clip = self.get_entry(key)
        if clip is None:
            return None
        return clip.media_type, clip.audio

    def snapshot(self, keys: set[RecordingKey]) -> dict[RecordingKey, tuple[str, bytes]]:
        with self._lock:
            return {
                key: (entry.media_type, entry.audio)
                for key, entry in self._clips.items()
                if key in keys
            }

    def _delete(self, key: RecordingKey):
        clip = self._clips.pop(key, None)
        if clip is not None:
            clip.timer.cancel()

    def delete(self, key: RecordingKey):
        with self._lock:
            self._delete(key)

    def delete_conditional(
        self,
        key: RecordingKey,
        *,
        take_id: str | None = None,
        if_match: str | None = None,
    ) -> tuple[bool, str]:
        card_id, revision = key
        with self._lock:
            if take_id is not None:
                self._record_withdrawn_locked(card_id, take_id)
            existing = self._clips.get(key)
            has_clip = existing is not None
            current_etag = existing.etag if existing is not None else format_etag(revision, None)
            if if_match is not None and not etag_matches(if_match, current_etag, has_clip=has_clip):
                raise HTTPException(
                    412,
                    "Recording changed; refresh before deleting",
                    headers={"ETag": current_etag, "Cache-Control": "no-store"},
                )
            if take_id is not None:
                if existing is not None and existing.take_id == take_id:
                    self._delete(key)
                    return True, format_etag(revision, None)
                return False, current_etag
            deleted = existing is not None
            self._delete(key)
            return deleted, format_etag(revision, None)

    def clear(self):
        with self._lock:
            for entry in self._clips.values():
                entry.timer.cancel()
            self._clips.clear()
            self._withdrawn_takes.clear()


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
