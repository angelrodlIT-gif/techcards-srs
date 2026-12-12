from base64 import b64encode
from datetime import UTC, datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from pydantic import AwareDatetime, BaseModel, ConfigDict, field_validator
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session

from app.card_locks import card_write
from app.db import get_db
from app.interviews import erase_session, require_interview_request
from app.models import Card, Deck, ErrorLog, InterviewSession, Review, Source
from app.pronunciation import recordings, require_loopback, spoken_recordings

router = APIRouter(prefix="/personal-data", tags=["personal data"])
DB = Annotated[Session, Depends(get_db)]
Collection = Literal["decks", "cards", "reviews", "error_logs", "sources", "recordings"]
TimedCollection = Literal["reviews", "error_logs"]

# The export format names its fields explicitly so new storage stays private until reviewed.
EXPORT_FIELDS = {
    Deck: "id name description",
    Card: (
        "id deck_id legacy_deck_id front back kind source_label source_id "
        "accepted_answers explanation repetitions interval_days ease_factor due_date"
    ),
    Review: (
        "id card_id legacy_card_id quality reviewed_at interval_days ease_factor "
        "repetitions due_date"
    ),
    ErrorLog: "id attempted corrected rationale status card_id legacy_card_id created_at",
    Source: "id label url normalized_url excerpt status",
    InterviewSession: "id role source_id created_at completed turns",
}
MODELS = {model.__tablename__: model for model in (Deck, Card, Review, ErrorLog, Source)}
RETENTION_TIMESTAMPS = {"reviews": Review.reviewed_at, "error_logs": ErrorLog.created_at}


class RetentionInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    collection: TimedCollection
    before: AwareDatetime

    @field_validator("before", mode="before")
    @classmethod
    def require_date_time(cls, value):
        if not isinstance(value, str) or len(value) > 64 or "T" not in value:
            raise ValueError("Use an ISO 8601 date and time with a timezone offset")
        return value


class RetentionResult(BaseModel):
    collection: TimedCollection
    before: AwareDatetime
    matched: int


def export_value(value):
    if isinstance(value, datetime):
        # SQLite returns naive datetimes for timestamps written in UTC.
        return value.replace(tzinfo=value.tzinfo or UTC).astimezone(UTC)
    return value


@router.get("/export")
def export_personal_data(
    db: DB, response: Response, request: Request, include_recordings: bool = False
):
    if include_recordings:
        require_loopback(request, "Recording export requires a direct loopback connection")
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
    elif db.get_bind().dialect.name == "sqlite":
        # The sqlite3 legacy transaction mode does not begin a transaction on SELECT.
        db.execute(text("BEGIN"))

    tables = {}
    recording_keys, spoken_keys = set(), set()
    for model, fields in EXPORT_FIELDS.items():
        columns = [model.__table__.c[name] for name in fields.split()]
        if model is Card and include_recordings:
            columns.extend((Card.pronunciation_revision, Card.spoken_revision))
        rows = db.execute(select(*columns).order_by(model.id)).mappings()
        exported = []
        for row in rows:
            entry = {key: export_value(value) for key, value in row.items()}
            if model is Card and include_recordings:
                recording_keys.add((entry["id"], entry.pop("pronunciation_revision")))
                spoken_keys.add((entry["id"], entry.pop("spoken_revision")))
            exported.append(entry)
        if model is InterviewSession and exported:
            require_interview_request(request)
        tables[model.__tablename__] = exported
    if include_recordings:
        # Pronunciation entries keep their original shape; spoken entries are tagged.
        clips = [
            (card_id, 0, media_type, audio, {})
            for (card_id, _), (media_type, audio) in recordings.snapshot(recording_keys).items()
        ] + [
            (card_id, 1, media_type, audio, {"kind": "spoken"})
            for (card_id, _), (media_type, audio) in spoken_recordings.snapshot(spoken_keys).items()
        ]
        tables["recordings"] = [
            {
                "card_id": card_id,
                "media_type": media_type,
                "audio_base64": b64encode(audio).decode("ascii"),
                **tag,
            }
            for card_id, _, media_type, audio, tag in sorted(clips, key=lambda clip: clip[:2])
        ]
    response.headers["Cache-Control"] = "no-store"
    version = 2 if include_recordings else 1
    response.headers["Content-Disposition"] = (
        f'attachment; filename="techcards-personal-data-v{version}.json"'
    )
    return {"format_version": version, "data": tables}


def deleted_cards(model, predicate):
    """Select the cards that ``delete_rows(db, model, predicate)`` deletes, or None."""
    selected = select(model.id).where(predicate)
    return {
        Deck: Card.deck_id.in_(selected),
        Card: predicate,
        Source: Card.source_id.in_(selected),
        ErrorLog: Card.id.in_(select(ErrorLog.card_id).where(predicate)),
    }.get(model)


def delete_rows(db: Session, model, predicate) -> int:
    """Delete matching rows and their cards. Run it inside ``card_write`` for those cards."""
    card_filter = deleted_cards(model, predicate)
    recording_keys = (
        db.execute(
            select(Card.id, Card.pronunciation_revision, Card.spoken_revision)
            .where(card_filter)
            .with_for_update()
        ).all()
        if card_filter is not None
        else []
    )
    if card_filter is not None and model is not Card:
        db.execute(delete(Card).where(card_filter))
    result = db.execute(delete(model).where(predicate).execution_options(synchronize_session=False))
    db.commit()
    for card_id, revision, spoken_revision in recording_keys:
        recordings.delete((card_id, revision))
        spoken_recordings.delete((card_id, spoken_revision))
    return result.rowcount


@router.delete("/interview_sessions/{session_id}", status_code=204)
def erase_interview_session(session_id: UUID, db: DB, request: Request):
    require_interview_request(request)
    erase_session(db, session_id)


@router.delete("/{collection}/{identifier}", status_code=204)
def erase_personal_row(
    collection: Collection,
    identifier: Annotated[int, Path(gt=0, le=2**63 - 1)],
    db: DB,
    request: Request,
):
    if collection == "recordings":
        require_loopback(request, "Recording deletion requires a direct loopback connection")
    if db.get_bind().dialect.name == "postgresql" and identifier > 2**31 - 1:
        raise HTTPException(422, "Personal data ID exceeds database range")
    if collection == "recordings":
        with card_write(db, Card.id == identifier):
            card = db.scalar(select(Card).where(Card.id == identifier).with_for_update())
            if card is None:
                raise HTTPException(404, "Recording not found")
            key, spoken = (card.id, card.pronunciation_revision), (card.id, card.spoken_revision)
            if not recordings.snapshot({key}) and not spoken_recordings.snapshot({spoken}):
                raise HTTPException(404, "Recording not found")
            # Rotate both revisions so copies cached by other workers become unreachable.
            card.pronunciation_revision = uuid4().hex
            card.spoken_revision = uuid4().hex
            db.commit()
        recordings.delete(key)
        spoken_recordings.delete(spoken)
        return Response(status_code=204)
    model = MODELS[collection]
    predicate = model.id == identifier
    with card_write(db, deleted_cards(model, predicate)):
        if db.scalar(select(model.id).where(predicate)) is None:
            raise HTTPException(404, "Personal data row not found")
        delete_rows(db, model, predicate)
    return Response(status_code=204)


@router.post("/retention", response_model=RetentionResult)
def retain(payload: RetentionInput, db: DB):
    model = MODELS[payload.collection]
    try:
        before = payload.before.astimezone(UTC)
    except OverflowError:
        raise HTTPException(422, "Retention cutoff is outside the UTC date range") from None
    predicate = RETENTION_TIMESTAMPS[payload.collection] < before
    with card_write(db, deleted_cards(model, predicate)):
        matched = delete_rows(db, model, predicate)
    return RetentionResult(collection=payload.collection, before=before, matched=matched)
