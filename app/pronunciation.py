import re
from collections import OrderedDict
from threading import Lock, Timer
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException, Request

from app.models import Card
from app.schemas import PronunciationCompareInput, PronunciationCompareOut

MAX_BYTES = 512 * 1024
MAX_CLIPS = 32
TTL = 3600
MEDIA_TYPES = {"audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp4"}
CLIENT_TAKE_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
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


class RecordingStore:
    def __init__(self):
        self._lock = Lock()
        self._clips: OrderedDict[RecordingKey, tuple[str, bytes, Timer, str, str | None]] = (
            OrderedDict()
        )

    def put(
        self,
        key: RecordingKey,
        media_type: str,
        audio: bytes,
        *,
        etag: str | None = None,
        client_take_id: str | None = None,
    ) -> str:
        clip_etag = etag or uuid4().hex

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
                _, (_, _, oldest, _, _) = self._clips.popitem(last=False)
                oldest.cancel()
            self._clips[key] = media_type, audio, timer, clip_etag, client_take_id
            timer.start()
        return clip_etag

    def get(self, key: RecordingKey) -> tuple[str, bytes] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1]

    def get_entry(self, key: RecordingKey) -> tuple[str, bytes, str, str | None] | None:
        with self._lock:
            clip = self._clips.get(key)
            if clip is None:
                return None
            self._clips.move_to_end(key)
            return clip[0], clip[1], clip[3], clip[4]

    def snapshot(self, keys: set[RecordingKey]) -> dict[RecordingKey, tuple[str, bytes]]:
        with self._lock:
            return {
                key: (media_type, audio)
                for key, (media_type, audio, _, _, _) in self._clips.items()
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
            for _, _, timer, _, _ in self._clips.values():
                timer.cancel()
            self._clips.clear()


recordings = RecordingStore()


def normalize_client_take_id(raw: str | None) -> str | None:
    if raw is None:
        return None
    token = raw.strip()
    if not token:
        return None
    if not CLIENT_TAKE_ID_RE.fullmatch(token):
        raise HTTPException(400, "Invalid X-Client-Take-Id header")
    return token


def format_etag(revision: str | None) -> str | None:
    return f'"{revision}"' if revision else None


def etag_headers(revision: str | None, *, client_take_id: str | None = None) -> dict[str, str]:
    headers = {"Cache-Control": "no-store"}
    etag = format_etag(revision)
    if etag is not None:
        headers["ETag"] = etag
    if client_take_id is not None:
        headers["X-Client-Take-Id"] = client_take_id
    return headers


def parse_if_match(raw: str | None) -> set[str] | Literal["*"] | None:
    if raw is None:
        return None
    stripped = raw.strip()
    if stripped == "*":
        return "*"
    tags: set[str] = set()
    for part in stripped.split(","):
        token = part.strip()
        if len(token) >= 2 and token[0] == '"' and token[-1] == '"':
            inner = token[1:-1]
            if inner and '"' not in inner:
                tags.add(inner)
    return tags


def etag_matches(
    if_match: set[str] | Literal["*"], revision: str | None, *, has_clip: bool
) -> bool:
    if if_match == "*":
        return has_clip
    return revision is not None and revision in if_match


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
