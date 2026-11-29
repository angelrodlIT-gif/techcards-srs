import re
from datetime import UTC, datetime
from ipaddress import IPv4Address
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
)
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db import get_db, lock_personal_write, uses_local_postgres
from app.models import InterviewSession, Source
from app.pronunciation import require_loopback
from app.review_body import BoundedReviewRoute

Role = Literal["cloud_support", "junior_aws", "python_backend"]
Kind = Literal["technical", "follow_up", "behavioral"]

PROMPTS = {
    "cloud_support": (
        "An AWS Application Load Balancer returns intermittent 504s. How would you triage it?",
        "Health checks pass. How would you investigate slow requests and verify the cause?",
        "Describe a real support incident you handled under time pressure.",
    ),
    "junior_aws": (
        "An EC2 instance in a private subnet cannot reach a public API. Trace the network path.",
        "How would you verify the subnet route and tell a routing failure from a DNS failure?",
        "Describe a real situation where you had to learn an unfamiliar infrastructure concept.",
    ),
    "python_backend": (
        "A FastAPI endpoint inserts duplicate rows in PostgreSQL. How would you prevent this?",
        "How would you test overlapping requests and measure the latency cost of the fix?",
        "Describe a real backend bug or design trade-off you worked through with a teammate.",
    ),
}

# Match only complete, known claims. Surface the original sentence for human review.
CORRECTIONS = {
    "an alb 504 means the target is healthy": (
        "An ALB 504 can mean the target failed to respond within the idle timeout. "
        "A passing health check does not prove that a particular request succeeded."
    ),
    "a private subnet needs a direct route to an internet gateway for outbound ipv4": (
        "For outbound IPv4 through a public NAT gateway, route the private subnet to "
        "the NAT gateway and route the gateway's public subnet to the internet gateway."
    ),
    "a select before an insert guarantees uniqueness": (
        "Two transactions can both observe an absent row. Enforce uniqueness with "
        "a database constraint and handle a conflicting insert."
    ),
}


def valid_text(value: str) -> str:
    if "\x00" in value or any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        raise ValueError("Expected UTF-8 text without NUL")
    return value


PrivateText = Annotated[
    str,
    StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=5000),
    AfterValidator(valid_text),
]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Start(Input):
    role: Role
    source_id: Annotated[int, Field(strict=True, gt=0, le=2**63 - 1)] | None = None


class Answer(Input):
    answer: PrivateText
    consent: Annotated[bool, Field(strict=True)]


class Review(Input):
    decision: Literal["accepted", "edited", "dismissed"]
    notes: PrivateText | None = None


class Feedback(BaseModel):
    english_clarity: str
    technical_accuracy: str
    star_structure: str
    uncertainty_note: str


class Turn(BaseModel):
    id: UUID
    kind: Kind
    prompt: str
    answer: str | None = None
    feedback: Feedback | None = None
    review: Review | None = None


class SessionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: UUID
    role: Role
    source_id: int | None
    created_at: datetime
    completed: bool
    turns: list[Turn]

    @field_validator("created_at")
    @classmethod
    def normalize_utc(cls, value: datetime) -> datetime:
        return value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC)


def evaluate(turn: Turn, answer: str) -> Feedback:
    correction = CORRECTIONS.get(answer.rstrip(".").casefold())
    technical = (
        f"“{answer}” — {correction}"
        if correction
        else "No recognized claim to correct. Verify technical claims with a human reviewer."
    )
    longest = max(len(segment.split()) for segment in re.split(r"[.!?]", answer))
    english = (
        f"One stretch has {longest} words without sentence-ending punctuation. "
        "Consider separating the main claim from supporting details."
        if longest > 40
        else "Ask a reviewer to check whether the main point and sequence are clear."
    )
    star = "STAR is optional for this turn. Explain your reasoning and how you verified it."
    if turn.kind == "behavioral":
        labels = set(re.findall(r"^\s*(situation|task|action|result)\s*:", answer.lower(), re.M))
        missing = [
            label for label in ("situation", "task", "action", "result") if label not in labels
        ]
        star = (
            "Unlabeled STAR elements: " + ", ".join(missing) + ". "
            "They may already be present in the narrative."
            if missing
            else "All four STAR headings are present. Check that each gives concrete evidence."
        )
    return Feedback(
        english_clarity=english,
        technical_accuracy=technical,
        star_structure=star,
        uncertainty_note="Offline feedback is limited and requires human review.",
    )


def compose_gateway() -> str | None:
    if not get_settings().interview_trust_compose_gateway:
        return None
    try:
        lines = Path("/proc/net/route").read_text().splitlines()[1:]
    except OSError:
        return None
    gateways = set()
    for line in lines:
        fields = line.split()
        if len(fields) >= 8 and fields[1] == fields[7] == "00000000" and fields[3] == "0003":
            try:
                gateways.add(str(IPv4Address(bytes.fromhex(fields[2])[::-1])))
            except ValueError:
                return None
    if len(gateways) == 1:
        return gateways.pop()
    return None


def require_interview_request(request: Request) -> None:
    require_loopback(request, "Interviews require a local connection", gateway=compose_gateway())
    origin = request.headers.get("origin")
    if origin is not None and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Cross-origin interview requests are unavailable")


def private_request(request: Request, response: Response) -> None:
    require_interview_request(request)
    response.headers["Cache-Control"] = "no-store"


def require_private_storage(db: Session) -> None:
    if db.get_bind().dialect.name == "sqlite":
        return
    if uses_local_postgres(db) and db.scalar(
        text("""
        SELECT current_setting('log_error_verbosity') = 'terse'
           AND current_setting('log_min_error_statement') = 'panic'
           AND current_setting('log_parameter_max_length_on_error') = '0'
           AND current_setting('log_parameter_max_length') = '0'
           AND current_setting('log_statement') = 'none'
    """)
    ):
        return
    raise HTTPException(403, "Interview storage requires local PostgreSQL with private logging")


router = APIRouter(
    prefix="/interviews",
    tags=["interviews"],
    route_class=BoundedReviewRoute,
    dependencies=[Depends(private_request)],
)
DB = Annotated[Session, Depends(get_db)]


def find_session(db: Session, session_id: UUID) -> InterviewSession:
    session = db.get(InterviewSession, str(session_id))
    if session is None:
        raise HTTPException(404, "Interview session not found")
    return session


def locked_session(db: Session, session_id: UUID) -> InterviewSession:
    require_private_storage(db)
    lock_personal_write(db)
    return find_session(db, session_id)


def persist(db: Session, session: InterviewSession) -> SessionOut:
    result = SessionOut.model_validate(session)
    db.commit()
    return result


@router.post("", status_code=201)
def start(payload: Start, db: DB) -> SessionOut:
    require_private_storage(db)
    lock_personal_write(db)
    source_id = payload.source_id
    if source_id is not None:
        if db.get_bind().dialect.name == "postgresql" and source_id > 2**31 - 1:
            raise HTTPException(422, "Source ID exceeds database range")
        source = db.get(Source, source_id, with_for_update=True)
        if source is None or source.status == "discarded":
            raise HTTPException(404, "Eligible source not found")

    technical, follow_up, behavioral = PROMPTS[payload.role]
    if source_id is not None:
        technical += " Relate your answer to the responsibilities in the linked vacancy."
    turns = [
        Turn(id=uuid4(), kind="technical", prompt=technical),
        Turn(id=uuid4(), kind="follow_up", prompt=follow_up),
        Turn(
            id=uuid4(),
            kind="behavioral",
            prompt=behavioral + " Use STAR and report only outcomes you observed.",
        ),
    ]
    session = InterviewSession(
        id=str(uuid4()),
        role=payload.role,
        source_id=source_id,
        created_at=datetime.now(UTC),
        completed=False,
        turns=[turn.model_dump(mode="json") for turn in turns],
    )
    db.add(session)
    return persist(db, session)


@router.get("")
def list_sessions(db: DB) -> list[SessionOut]:
    return [
        SessionOut.model_validate(session)
        for session in db.scalars(
            select(InterviewSession).order_by(InterviewSession.created_at, InterviewSession.id)
        )
    ]


@router.get("/{session_id}")
def detail(session_id: UUID, db: DB) -> SessionOut:
    return SessionOut.model_validate(find_session(db, session_id))


def get_turn(session: InterviewSession, turn_id: UUID) -> tuple[int, Turn]:
    for index, turn in enumerate(session.turns):
        if turn["id"] == str(turn_id):
            return index, Turn.model_validate(turn)
    raise HTTPException(404, "Interview turn not found")


def save_turn(db: Session, session: InterviewSession, index: int, turn: Turn) -> Turn:
    turns = session.turns.copy()
    turns[index] = turn.model_dump(mode="json")
    session.turns = turns
    db.commit()
    return turn


@router.post("/{session_id}/turns/{turn_id}/answer")
def answer_turn(session_id: UUID, turn_id: UUID, payload: Answer, db: DB) -> Turn:
    if not payload.consent:
        raise HTTPException(422, "Consent is required to store an interview answer")
    session = locked_session(db, session_id)
    if session.completed:
        raise HTTPException(409, "Interview session is complete")
    index, turn = get_turn(session, turn_id)
    if turn.answer is not None or any(row["answer"] is None for row in session.turns[:index]):
        raise HTTPException(409, "Only the next unanswered turn can be answered")
    turn.answer = payload.answer
    turn.feedback = evaluate(turn, payload.answer)
    return save_turn(db, session, index, turn)


@router.post("/{session_id}/turns/{turn_id}/review")
def review_turn(session_id: UUID, turn_id: UUID, payload: Review, db: DB) -> Turn:
    if payload.decision == "edited" and payload.notes is None:
        raise HTTPException(422, "Edited reviews require notes")
    session = locked_session(db, session_id)
    index, turn = get_turn(session, turn_id)
    if turn.answer is None:
        raise HTTPException(409, "Answer this turn before reviewing it")
    turn.review = payload
    return save_turn(db, session, index, turn)


@router.post("/{session_id}/complete")
def complete(session_id: UUID, db: DB) -> SessionOut:
    session = locked_session(db, session_id)
    if any(turn["answer"] is None for turn in session.turns):
        raise HTTPException(409, "Answer all turns before completing the interview")
    session.completed = True
    return persist(db, session)


def erase_session(db: Session, session_id: UUID) -> None:
    lock_personal_write(db)
    result = db.execute(delete(InterviewSession).where(InterviewSession.id == str(session_id)))
    if not result.rowcount:
        raise HTTPException(404, "Interview session not found")
    db.commit()


@router.delete("/{session_id}", status_code=204)
def erase(session_id: UUID, db: DB):
    erase_session(db, session_id)
