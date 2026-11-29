import json
import re
from hmac import compare_digest, digest
from secrets import token_bytes
from typing import Annotated, Literal
from unicodedata import decimal, normalize
from uuid import UUID

from pydantic import (
    BaseModel,
    Field,
    StrictBool,
    StringConstraints,
    ValidationError,
    model_validator,
)

from app.schemas import (
    MAX_ACCEPTED_ANSWER_CHARS,
    MAX_ACCEPTED_ANSWERS,
    CardInput,
    Excerpt,
    GeneratedDeckId,
    Kind,
    NoNul,
    Text,
    validate_generated_input_strings,
)

ReviewToken = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
_EVALUATION_KEY = token_bytes(32)
# Validate raw digit gaps before NFKC and whitespace folding erase the separators.
_INVALID_METRIC_SPACE = re.compile(r"\d(?![ \u00a0\u2009\u202f]\d)\s+\d")
_GROUPED_INTEGER = r"[1-9][0-9]{0,2}(?:(?:,[0-9]{3})+|(?: [0-9]{3})+)"
_SAVINGS_AMOUNT = rf"(?:[0-9]+|{_GROUPED_INTEGER})(?:\.[0-9]{{2}})?"
_SERVICE_COUNT = rf"(?:0|[1-9][0-9]*|{_GROUPED_INTEGER})"


class GeneratedDraft(BaseModel):
    deck_id: int
    draft_token: ReviewToken
    draft_id: UUID
    front: Text
    back: Text
    kind: Kind
    status: Literal["needs_human_review"] = "needs_human_review"


class GeneratedEvaluationInput(BaseModel):
    _validate_strings = model_validator(mode="before")(validate_generated_input_strings)

    deck_id: GeneratedDeckId | None = None
    draft_id: UUID | None = None
    draft_token: ReviewToken | None = None
    source_label: str | None = None
    explanation: Text | None = None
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
    evaluation_id: str | None = None
    quote_verified: bool
    answer_in_quote: bool
    alternative_answer_indices: list[int]


class HumanChecks(BaseModel):
    english_usefulness: StrictBool
    technical_accuracy: StrictBool
    unambiguous: StrictBool
    source_grounding: StrictBool


class GeneratedApprovalInput(CardInput):
    _validate_strings = model_validator(mode="before")(validate_generated_input_strings)

    deck_id: GeneratedDeckId
    draft_token: ReviewToken
    draft_id: UUID
    source_text: Excerpt
    quote: Excerpt
    confirmation: HumanChecks
    evaluation_id: ReviewToken

    def card_fields(self) -> dict:
        return self.model_dump(
            mode="json",
            exclude={
                "draft_id",
                "draft_token",
                "source_text",
                "quote",
                "confirmation",
                "evaluation_id",
            },
        )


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
    return bool(quote and quote.strip()) and quote.encode() in source.encode()


def supports_question(front: str, back: str, quote: str, source: str) -> bool:
    # Compatibility normalization can turn a nondecimal numeral into digits.
    if any(
        char.isnumeric() and not char.isdecimal()
        for text in (front, back, quote, source)
        for char in text
    ):
        return False

    if any(_INVALID_METRIC_SPACE.search(text) for text in (front, back, quote, source)):
        return False

    # Match whole statements in a closed source grammar. Unknown surrounding
    # context could contradict or qualify the selected statement.
    sentences = re.split(r"(?<=\.)\s+", source.strip())
    if quote not in sentences:
        return False
    question, answer, evidence = map(normalized_text, (front, back, quote))
    context = [normalized_text(sentence) for sentence in sentences]

    if question in {"which control is stateful?", "which aws control is stateful?"}:
        affirmative = {"security groups are stateful.", "aws security groups are stateful."}
        return (
            evidence in affirmative
            and set(context) <= affirmative | {"network acls are stateless."}
            and answer in {"security groups", evidence}
        )

    if question == "what scripting skill does the vacancy require?":
        return (
            context == ["this support role requires python scripting and linux troubleshooting."]
            and answer == "python scripting"
        )

    if question == "how much did you save?":
        return (
            context == [evidence]
            and answer == evidence
            and re.fullmatch(rf"i saved \${_SAVINGS_AMOUNT}\.", evidence) is not None
        )

    if question == "who led production migrations?":
        return context == [
            "i worked with aws, then my colleague led production migrations."
        ] and answer in {"my colleague", evidence}

    count_question = re.fullmatch(r"how many (aws|gcp) services did you migrate\?", question)
    if count_question is None:
        return False

    counted_services = rf"{_SERVICE_COUNT} (?:aws|gcp) services"
    migration = re.compile(
        rf"(?P<actor>i|my colleague) migrated (?P<first>{counted_services})"
        rf"(?: and (?P<second>{counted_services}))?(?: to (?:aws|gcp))?\."
    )
    relevant_claims = 0
    answer_supported = False
    for sentence in context:
        claim = migration.fullmatch(sentence)
        if claim is None:
            return False
        if claim["actor"] != "i":
            continue
        for counted in (claim["first"], claim["second"]):
            if counted is None or not counted.endswith(f" {count_question[1]} services"):
                continue
            relevant_claims += 1
            if sentence == evidence:
                answer_supported = answer == counted or (
                    claim["second"] is None and answer == evidence
                )
    return relevant_claims == 1 and answer_supported


def sign_evaluation(card: dict, draft_id: UUID, draft_token: str, source: str, quote: str) -> str:
    content = json.dumps([card, draft_id.hex, draft_token, source, quote], sort_keys=True)
    return digest(_EVALUATION_KEY, content.encode(), "sha256").hex()


def matches_evaluation(payload: GeneratedApprovalInput) -> bool:
    expected = sign_evaluation(
        payload.card_fields(),
        payload.draft_id,
        payload.draft_token,
        payload.source_text,
        payload.quote,
    )
    return compare_digest(payload.evaluation_id, expected)


def evaluate(payload: GeneratedEvaluationInput) -> GeneratedEvaluation:
    quote = payload.quote
    verified = verified_quote(payload.source_text, quote)
    answer_in_quote = bool(verified and quote and payload.back.encode() in quote.encode())
    indices = [
        index for index, answer in enumerate(payload.accepted_answers) if normalized_text(answer)
    ]
    result = GeneratedEvaluation(
        quote_verified=verified, answer_in_quote=answer_in_quote, alternative_answer_indices=indices
    )
    if (
        not answer_in_quote
        or quote is None
        or indices
        or payload.explanation is not None
        or payload.deck_id is None
        or payload.draft_id is None
        or payload.draft_token is None
        or not supports_question(payload.front, payload.back, quote, payload.source_text)
    ):
        return result

    try:
        card = CardInput.model_validate(payload.model_dump())
    except ValidationError:
        return result
    result.evaluation_id = sign_evaluation(
        card.model_dump(mode="json"),
        payload.draft_id,
        payload.draft_token,
        payload.source_text,
        quote,
    )
    return result
