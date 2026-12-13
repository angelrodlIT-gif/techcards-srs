import json
from base64 import b64encode
from datetime import UTC, datetime
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from fastapi.encoders import jsonable_encoder
from pydantic import AwareDatetime, BaseModel, ConfigDict, field_validator
from sqlalchemy import delete, select, text
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.db import get_db, lock_personal_write
from app.interviews import erase_session, require_interview_request
from app.models import Card, Deck, ErrorLog, InterviewSession, Review, Source
from app.pronunciation import recordings, require_loopback, reread_card, spoken_recordings
from app.spoken import current_spoken_clip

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
        # End the snapshot now: clips are captured and revalidated when the body is sent.
        db.rollback()
        return RecordingExport(db.get_bind(), tables, recording_keys, spoken_keys)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Content-Disposition"] = (
        'attachment; filename="techcards-personal-data-v1.json"'
    )
    return {"format_version": 1, "data": tables}


def render_json(value) -> bytes:
    # Same encoding as FastAPI's default JSON response.
    return json.dumps(
        jsonable_encoder(value), ensure_ascii=False, allow_nan=False, separators=(",", ":")
    ).encode("utf-8")


class RecordingExport(Response):
    """Version 2 export whose clips are captured and revalidated as the body is sent.

    The tables come from one consistent snapshot read while the endpoint ran, and they
    are encoded at once. No clip is captured then. When the response is sent, every
    candidate clip is captured from memory and encoded, and then each one is revalidated
    against a fresh read of its card row: spoken clips through ``current_spoken_clip``
    (the check that replay and transcription use) and pronunciation clips against the
    row's pronunciation revision. A clip whose card was edited or deleted after the
    snapshot, by any worker, is left out. Only those rereads and a join of the
    pre-encoded bytes run before the first byte goes out (see docs/PERSONAL_DATA.md).
    """

    media_type = "application/json"

    def __init__(self, bind, tables: dict, recording_keys: set, spoken_keys: set):
        super().__init__()
        self.bind, self.recording_keys, self.spoken_keys = bind, recording_keys, spoken_keys
        tables_json = b",".join(
            render_json(name) + b":" + render_json(rows) for name, rows in tables.items()
        )
        self.head = b'{"format_version":2,"data":{' + tables_json + b',"recordings":['

    def is_current(self, spoken: bool, key, clip) -> bool:
        if spoken:
            try:
                current_spoken_clip(self.bind, key, clip)
            except HTTPException:
                return False
            return True
        row = reread_card(self.bind, key[0], Card.pronunciation_revision)
        return row is not None and row.pronunciation_revision == key[1]

    def render_body(self) -> bytes:
        # Pronunciation entries keep their original shape; spoken entries are tagged.
        captured = [
            (key, False, clip) for key, clip in recordings.snapshot(self.recording_keys).items()
        ] + [
            (key, True, clip) for key, clip in spoken_recordings.snapshot(self.spoken_keys).items()
        ]
        captured.sort(key=lambda item: (item[0][0], item[1]))
        encoded = [
            (
                key,
                spoken,
                clip,
                render_json(
                    {
                        "card_id": key[0],
                        "media_type": clip[0],
                        "audio_base64": b64encode(clip[1]).decode("ascii"),
                        **({"kind": "spoken"} if spoken else {}),
                    }
                ),
            )
            for key, spoken, clip in captured
        ]
        # The last step before the bytes leave: revalidate every clip, then join.
        entries = [
            entry for key, spoken, clip, entry in encoded if self.is_current(spoken, key, clip)
        ]
        return self.head + b",".join(entries) + b"]}}"

    async def __call__(self, scope, receive, send):
        body = await run_in_threadpool(self.render_body)
        response = Response(
            body,
            media_type=self.media_type,
            headers={
                "Cache-Control": "no-store",
                "Content-Disposition": 'attachment; filename="techcards-personal-data-v2.json"',
            },
        )
        await response(scope, receive, send)


def delete_rows(db: Session, model, predicate) -> int:
    selected = select(model.id).where(predicate)
    card_filter = {
        Deck: Card.deck_id.in_(selected),
        Card: predicate,
        Source: Card.source_id.in_(selected),
        ErrorLog: Card.id.in_(select(ErrorLog.card_id).where(predicate)),
    }.get(model)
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
    lock_personal_write(db)
    if collection == "recordings":
        card = db.scalar(select(Card).where(Card.id == identifier).with_for_update())
        if card is None:
            raise HTTPException(404, "Recording not found")
        key, spoken = (card.id, card.pronunciation_revision), (card.id, card.spoken_revision)
        held = bool(recordings.snapshot({key}) or spoken_recordings.snapshot({spoken}))
        # Rotate both revisions even if this worker holds no clip, so copies cached by
        # other workers become unreachable too: every path that serves a clip rechecks
        # the revision first.
        card.pronunciation_revision = uuid4().hex
        card.spoken_revision = uuid4().hex
        db.commit()
        recordings.delete(key)
        spoken_recordings.delete(spoken)
        if not held:
            raise HTTPException(404, "Recording not found")
        return Response(status_code=204)
    model = MODELS[collection]
    predicate = model.id == identifier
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
    lock_personal_write(db)
    matched = delete_rows(db, model, predicate)
    return RetentionResult(collection=payload.collection, before=before, matched=matched)
