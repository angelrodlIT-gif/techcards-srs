from hmac import digest
from typing import Annotated, Literal
from unicodedata import decimal, normalize
from uuid import UUID

from pydantic import BaseModel, Field, StrictBool, StringConstraints

from app.schemas import (
    MAX_ACCEPTED_ANSWER_CHARS,
    MAX_ACCEPTED_ANSWERS,
    CardInput,
    Excerpt,
    Kind,
    NoNul,
    Text,
)


class GeneratedDraft(BaseModel):
    deck_id: int
    draft_token: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    draft_id: UUID
    front: Text
    back: Text
    kind: Kind
    status: Literal["needs_human_review"] = "needs_human_review"


class GeneratedEvaluationInput(BaseModel):
    front: Text
    back: Text
    kind: Kind
    source_text: Excerpt
    quote: Excerpt | None = None
    accepted_answers: list[
        Annotated[str, StringConstraints(max_length=MAX_ACCEPTED_ANSWER_CHARS), NoNul]
    ] = Field(default_factory=list, max_length=MAX_ACCEPTED_ANSWERS)


class GeneratedEvaluation(BaseModel):
    status: Literal["needs_human_review"] = "needs_human_review"
    quote_verified: bool
    answer_in_quote: bool
    alternative_answer_indices: list[int]


class HumanChecks(BaseModel):
    english_usefulness: StrictBool
    technical_accuracy: StrictBool
    unambiguous: StrictBool
    source_grounding: StrictBool


class GeneratedApprovalInput(CardInput):
    draft_token: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
    draft_id: UUID
    source_text: Excerpt
    quote: Excerpt
    confirmation: HumanChecks


def sign_draft(incarnation: str, draft_id: UUID, source: str) -> str:
    return digest(
        bytes.fromhex(incarnation), draft_id.bytes + source.strip().encode(), "sha256"
    ).hex()


def normalized_text(value: str) -> str:
    folded = normalize("NFKC", value).casefold()
    digits = "".join(str(decimal(char)) if char.isdecimal() else char for char in folded)
    return " ".join(digits.split())


def verified_quote(source: str, quote: str | None) -> bool:
    # Normalization must never manufacture source evidence.
    return bool(quote and normalized_text(quote)) and quote.encode() in source.encode()


def evaluate(payload: GeneratedEvaluationInput) -> GeneratedEvaluation:
    quote = payload.quote
    verified = verified_quote(payload.source_text, quote)
    return GeneratedEvaluation(
        quote_verified=verified,
        answer_in_quote=bool(verified and quote and payload.back.encode() in quote.encode()),
        alternative_answer_indices=[
            index
            for index, answer in enumerate(payload.accepted_answers)
            if normalized_text(answer)
        ],
    )
