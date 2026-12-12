"""Spoken technical drills and STAR answers.

Recordings use a temporary in-memory store separate from pronunciation clips.
Transcription is optional, off by default and pluggable. Feedback always uses
the learner-confirmed text and the offline interview rubric.
"""

import re
from typing import Annotated, Literal, Protocol
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field

from app.interviews import Feedback, PrivateText, Turn, evaluate
from app.schemas import ErrorSuggestionOut, Kind

SPOKEN_KINDS = frozenset({"interview_phrase", "behavioral"})
STAR_TERMS = ("situation", "task", "action", "result")
ACRONYM = re.compile(r"\b[A-Z][A-Z0-9]*[A-Z][A-Za-z0-9]*\b|/\d{1,3}\b")


class TranscriptionUnavailable(Exception):
    pass


class Transcriber(Protocol):
    """Speech-to-text adapter. Implementations may call a remote service.

    The card stays in use while ``transcribe`` runs, so edits and deletions of that
    card wait for it (see docs/SPOKEN_DRILLS.md). Writes to other cards never wait.
    Implementations must bound every network call with a timeout (30 seconds or
    less) and raise ``TranscriptionUnavailable`` when it expires.
    """

    name: str

    def transcribe(self, media_type: str, audio: bytes) -> str: ...


def get_transcriber() -> Transcriber | None:
    """Return the configured transcriber. None keeps transcription disabled (the default)."""
    return None


class SpokenTranscriptOut(BaseModel):
    card_id: int
    provider: str
    transcript: str
    check_terms: list[str]
    needs_review: Literal[True] = True
    review_note: str = (
        "Machine transcripts can mishear technical terms. Correct the text, then send it "
        "to the feedback endpoint with transcript_reviewed set to true."
    )


class SpokenFeedbackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    transcript: PrivateText
    transcript_reviewed: Annotated[bool, Field(strict=True)]
    save_error_draft: Annotated[bool, Field(strict=True)] = False
    consent: Annotated[bool, Field(strict=True)] = False


class SpokenFeedbackOut(BaseModel):
    card_id: int
    kind: Kind
    prompt: str
    transcript: str
    feedback: Feedback
    error_suggestion: ErrorSuggestionOut | None = None


def check_terms(kind: str, reference: str, transcript: str) -> list[str]:
    """List reference terms that a transcript lacks, which are likely misrecognitions."""
    expected = STAR_TERMS if kind == "behavioral" else ACRONYM.findall(reference)
    missing = (
        term
        for term in expected
        if not re.search(rf"(?<!\w){re.escape(term)}(?!\w)", transcript, re.IGNORECASE)
    )
    return list(dict.fromkeys(missing))


def spoken_feedback(kind: str, prompt: str, transcript: str) -> Feedback:
    """Apply the interview feedback rubric to the learner-confirmed transcript."""
    turn_kind = "behavioral" if kind == "behavioral" else "technical"
    return evaluate(Turn(id=uuid4(), kind=turn_kind, prompt=prompt), transcript)
