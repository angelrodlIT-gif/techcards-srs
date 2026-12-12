import logging
from collections.abc import Callable
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, date, datetime
from hashlib import sha256
from hmac import compare_digest
from typing import Annotated, Literal
from uuid import uuid4

from anyio import CancelScope
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import select, text, update
from sqlalchemy.exc import DBAPIError, IntegrityError, OperationalError, SQLAlchemyError
from sqlalchemy.orm import InstrumentedAttribute, Session, contains_eager, joinedload, selectinload
from starlette.concurrency import run_in_threadpool

from app.card_locks import card_lock_path, card_locks, card_write
from app.db import (
    get_database_dialect,
    get_db,
    lock_personal_write,
    lock_sqlite_write,
    uses_local_postgres,
)
from app.generated_review import (
    GeneratedApprovalInput,
    GeneratedDraft,
    GeneratedEvaluation,
    GeneratedEvaluationInput,
    evaluate,
    matches_evaluation,
    sign_draft,
)
from app.generator import (
    CardGenerator,
    GeneratorError,
    GeneratorUpstreamError,
    get_generator,
)
from app.interviews import PrivateText, compose_gateway
from app.interviews import router as interviews_router
from app.learning import LearningSummary, summarize_learning
from app.listening import AudioUnavailable, SynthesisLimitReached, listening_audio
from app.models import Card, Deck, ErrorLog, GeneratedApproval, Review, Source
from app.personal_data import delete_rows, deleted_cards
from app.personal_data import router as personal_data_router
from app.progress import ProgressSummary, summarize_progress
from app.pronunciation import (
    MAX_BYTES,
    MEDIA_TYPES,
    TTL,
    RecordingKey,
    RecordingStore,
    comparison,
    recordings,
    require_loopback,
    spoken_recordings,
)
from app.remediation import STAR_PREFIX, build_remediation_draft
from app.review_body import BoundedReviewRoute
from app.schemas import (
    MAX_LISTENING_CHARS,
    CardInput,
    CardOut,
    DeckInput,
    DeckOut,
    ErrorApproveInput,
    ErrorApproveOut,
    ErrorCategory,
    ErrorExportCardOut,
    ErrorExportItemOut,
    ErrorExportOut,
    ErrorLogInput,
    ErrorLogOut,
    ErrorStatus,
    ErrorSuggestionInput,
    ErrorSuggestionOut,
    GenerateInput,
    Kind,
    PronunciationCompareInput,
    PronunciationCompareOut,
    PronunciationRecordingOut,
    ReviewInput,
    ReviewOut,
    SourceApproveInput,
    SourceApproveOut,
    SourceInput,
    SourceOut,
    SourceStatus,
    StudyCardPrompt,
    StudyCardReveal,
    StudyGradeInput,
    StudyTemplateOut,
    SuggestedCardOut,
    TemplateCardInput,
)
from app.sm2 import Schedule, schedule_review
from app.spoken import (
    SPOKEN_KINDS,
    SpokenFeedbackInput,
    SpokenFeedbackOut,
    SpokenTranscriptOut,
    Transcriber,
    TranscriptionUnavailable,
    check_terms,
    get_transcriber,
    spoken_feedback,
)
from app.templates import STUDY_TEMPLATES, TEMPLATES_BY_ID
from app.ui import router as ui_router


def utc_now() -> datetime:
    return datetime.now(UTC)


def get_clock() -> Callable[[], datetime]:
    return utc_now


def normalize_utc(value: datetime) -> datetime:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("timestamp must be timezone-aware")
    return value.astimezone(UTC)


@asynccontextmanager
async def lifespan(_: FastAPI):
    try:
        yield
    finally:
        recordings.clear()
        spoken_recordings.clear()


app = FastAPI(title="TechCards SRS", version="0.1.0", lifespan=lifespan)
app.include_router(personal_data_router)
app.include_router(interviews_router)
app.include_router(ui_router)
DB = Annotated[Session, Depends(get_db)]
Generator = Annotated[CardGenerator, Depends(get_generator)]
Clock = Annotated[Callable[[], datetime], Depends(get_clock)]
OptionalTranscriber = Annotated[Transcriber | None, Depends(get_transcriber)]


@app.exception_handler(GeneratorError)
def handle_generator_error(_request: Request, exc: GeneratorError) -> JSONResponse:
    return JSONResponse(status_code=exc.status_code, content={"detail": str(exc)})


def database_failure() -> JSONResponse:
    logging.getLogger(__name__).error("Database operation failed")
    return JSONResponse(status_code=500, content={"detail": "Database operation failed"})


@app.exception_handler(RequestValidationError)
async def handle_request_validation_error(request: Request, exc: RequestValidationError):
    if isinstance(request.scope.get("route"), BoundedReviewRoute):
        detail = (
            "Invalid interview request"
            if request.scope["route"].path.startswith("/interviews")
            else "Invalid generated-card request"
        )
        return JSONResponse(status_code=422, content={"detail": detail})
    try:
        return await request_validation_exception_handler(request, exc)
    except UnicodeEncodeError:
        # Validation errors can include the original malformed text.
        return JSONResponse(status_code=422, content={"detail": "Text must be valid UTF-8"})


@app.exception_handler(DBAPIError)
def handle_database_error(_request: Request, _exc: DBAPIError) -> JSONResponse:
    return database_failure()


def require(db: Session, model, identifier: int):
    obj = db.get(model, identifier)
    if obj is None:
        raise HTTPException(404, f"{model.__name__} not found")
    return obj


def save(db: Session, obj):
    db.add(obj)
    db.commit()
    db.refresh(obj)
    return obj


@app.get("/health")
def health():
    return {"status": "ok"}


@app.post("/decks", response_model=DeckOut, status_code=201)
def create_deck(payload: DeckInput, db: DB):
    return save(db, Deck(**payload.model_dump()))


@app.get("/decks", response_model=list[DeckOut])
def list_decks(db: DB, offset: int = Query(0, ge=0), limit: int = Query(100, ge=1, le=100)):
    return db.scalars(select(Deck).order_by(Deck.id).offset(offset).limit(limit)).all()


@app.get("/decks/{deck_id}", response_model=DeckOut)
def get_deck(deck_id: int, db: DB):
    return require(db, Deck, deck_id)


@app.put("/decks/{deck_id}", response_model=DeckOut)
def update_deck(deck_id: int, payload: DeckInput, db: DB):
    lock_personal_write(db)
    deck = require(db, Deck, deck_id)
    deck.name, deck.description = payload.name, payload.description
    return save(db, deck)


@app.delete("/decks/{deck_id}", status_code=204)
def delete_deck(deck_id: int, db: DB):
    predicate = Deck.id == deck_id
    with card_write(db, deleted_cards(Deck, predicate)):
        require(db, Deck, deck_id)
        delete_rows(db, Deck, predicate)
    return Response(status_code=204)


@app.get("/decks/{deck_id}/due", response_model=list[CardOut])
def due_cards(
    deck_id: int,
    db: DB,
    clock: Clock,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
):
    require(db, Deck, deck_id)
    today = normalize_utc(clock()).date()
    return db.scalars(
        select(Card)
        .options(selectinload(Card.error_log))
        .where(Card.deck_id == deck_id, Card.due_date <= today)
        .order_by(Card.due_date, Card.id)
        .offset(offset)
        .limit(limit)
    ).all()


review_router = APIRouter(prefix="/cards/generate", route_class=BoundedReviewRoute)


def resolve_generated_deck_id(deck_id: int, dialect: str) -> int:
    if dialect == "postgresql" and deck_id > 2**31 - 1:
        raise HTTPException(404, "Deck not found")
    return deck_id


# Register static paths before /cards/{card_id}.
@review_router.post("", response_model=list[GeneratedDraft], status_code=200)
def generate_cards(payload: GenerateInput, db: DB, generator: Generator):
    deck_id = resolve_generated_deck_id(payload.deck_id, db.get_bind().dialect.name)
    incarnation = require(db, Deck, deck_id).incarnation
    db.rollback()
    generated = generator.generate(payload.text, payload.max_cards)
    if not generated:
        raise GeneratorUpstreamError("Generator returned no cards.")
    if (
        incarnation is None
        or db.scalar(select(Deck.incarnation).where(Deck.id == deck_id)) != incarnation
    ):
        raise HTTPException(404, "Deck not found")
    try:
        cards = [
            CardInput(deck_id=deck_id, front=card.front, back=card.back, kind=card.kind)
            for card in generated[: payload.max_cards]
        ]
    except ValidationError as exc:
        raise GeneratorUpstreamError("Generator returned invalid card output.") from exc
    drafts = []
    for card in cards:
        draft_id = uuid4()
        drafts.append(
            GeneratedDraft(
                deck_id=card.deck_id,
                draft_id=draft_id,
                draft_token=sign_draft(incarnation, draft_id, payload.text),
                front=card.front,
                back=card.back,
                kind=card.kind,
            )
        )
    return drafts


@review_router.post("/evaluate", response_model=GeneratedEvaluation)
def evaluate_generated_card(
    payload: GeneratedEvaluationInput, dialect: Annotated[str, Depends(get_database_dialect)]
):
    if payload.deck_id is not None:
        resolve_generated_deck_id(payload.deck_id, dialect)
    return evaluate(payload)


@review_router.post("/approve", response_model=CardOut, status_code=201)
def approve_generated_card(payload: GeneratedApprovalInput, db: DB, clock: Clock):
    if not all(payload.confirmation.model_dump().values()):
        raise HTTPException(422, "All four human checks must be confirmed")
    deck_id = resolve_generated_deck_id(payload.deck_id, db.get_bind().dialect.name)
    if not matches_evaluation(payload):
        raise HTTPException(422, "Evaluate the exact draft and source before approving")
    draft_id = payload.draft_id.hex
    receipt = GeneratedApproval(draft_id=draft_id, deck_id=deck_id)
    try:
        lock_personal_write(db)
        db.add(receipt)
        # The insert acquires SQLite's write lock or PostgreSQL's FK lock on the deck.
        db.flush()
        incarnation = db.scalar(select(Deck.incarnation).where(Deck.id == deck_id))
        if incarnation is None or not compare_digest(
            payload.draft_token, sign_draft(incarnation, payload.draft_id, payload.source_text)
        ):
            raise HTTPException(404, "Draft does not match this deck and source")
        card = Card(
            **payload.card_fields(),
            due_date=normalize_utc(clock()).date(),
        )
        db.add(card)
        db.flush()
        result = CardOut.model_validate(card)
        db.commit()
    except IntegrityError:
        db.rollback()
        if db.get(GeneratedApproval, draft_id) is not None:
            raise HTTPException(409, "Draft was already approved") from None
        if db.get(Deck, deck_id) is None:
            raise HTTPException(404, "Deck not found") from None
        return database_failure()
    except SQLAlchemyError:
        db.rollback()
        return database_failure()
    except Exception:
        db.rollback()
        raise
    return result


app.include_router(review_router)


@app.post("/cards", response_model=CardOut, status_code=201)
def create_card(payload: CardInput, db: DB, clock: Clock):
    lock_personal_write(db)
    require(db, Deck, payload.deck_id)
    today = normalize_utc(clock()).date()
    return save(db, Card(**payload.model_dump(), due_date=today))


@app.get("/cards", response_model=list[CardOut])
def list_cards(
    db: DB,
    deck_id: int | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
):
    query = select(Card).options(selectinload(Card.error_log)).order_by(Card.id)
    if deck_id is not None:
        require(db, Deck, deck_id)
        query = query.where(Card.deck_id == deck_id)
    return db.scalars(query.offset(offset).limit(limit)).all()


@app.get("/cards/{card_id}", response_model=CardOut)
def get_card(card_id: int, db: DB):
    return require(db, Card, card_id)


@app.put("/cards/{card_id}", response_model=CardOut)
def update_card(card_id: int, payload: CardInput, db: DB):
    # Waits for a replay or transcription of this card, in any worker, to finish.
    with card_write(db, Card.id == card_id):
        card = db.get(Card, card_id, with_for_update=True)
        if card is None:
            raise HTTPException(404, "Card not found")
        require(db, Deck, payload.deck_id)
        old_recording, old_spoken = recording_key(card), spoken_key(card)
        reference_changed = (card.deck_id, card.kind, card.back) != (
            payload.deck_id,
            payload.kind,
            payload.back,
        )
        drill_changed = reference_changed or card.front != payload.front
        if reference_changed:
            card.pronunciation_revision = uuid4().hex
        if drill_changed:
            # Committed with the edit, so from the commit on every worker resolves the
            # spoken key to the new revision and rejects uploads of the old one.
            card.spoken_revision = uuid4().hex
        for key, value in payload.model_dump().items():
            setattr(card, key, value)
        saved = save(db, card)
    if reference_changed:
        recordings.delete(old_recording)
    if drill_changed:
        # Only the superseded revision's key is removed; an upload accepted after the
        # commit is stored under the new revision and is never touched here.
        spoken_recordings.delete(old_spoken)
    return saved


@app.delete("/cards/{card_id}", status_code=204)
def delete_card(card_id: int, db: DB):
    with card_write(db, Card.id == card_id):
        require(db, Card, card_id)
        delete_rows(db, Card, Card.id == card_id)
    return Response(status_code=204)


def record_review(
    db: Session, card_id: int, quality: int, clock: Callable[[], datetime]
) -> ReviewOut:
    lock_sqlite_write(db)
    try:
        card = db.scalar(select(Card).where(Card.id == card_id).with_for_update())
        if card is None:
            raise HTTPException(404, "Card not found")
        now = normalize_utc(clock())
        result = schedule_review(
            Schedule(card.repetitions, card.interval_days, card.ease_factor),
            quality,
            now.date(),
        )
        card.repetitions = result.schedule.repetitions
        card.interval_days = result.schedule.interval_days
        card.ease_factor = result.schedule.ease_factor
        card.due_date = result.due_date
        review = Review(
            card_id=card.id,
            quality=quality,
            reviewed_at=now,
            interval_days=card.interval_days,
            ease_factor=card.ease_factor,
            repetitions=card.repetitions,
            due_date=card.due_date,
        )
        db.add(review)
        db.flush()
        review_out = ReviewOut.model_validate(review)
        db.commit()
    except Exception:
        db.rollback()
        raise
    return review_out


@app.post("/reviews", response_model=ReviewOut, status_code=201)
def create_review(payload: ReviewInput, db: DB, clock: Clock):
    return record_review(db, payload.card_id, payload.quality, clock)


@app.get("/analytics/learning", response_model=LearningSummary)
def learning_summary(db: DB, start: date | None = None, end: date | None = None):
    if start is not None and end is not None and start > end:
        raise HTTPException(422, "start must be on or before end")
    return summarize_learning(db, start, end)


ProgressDate = Annotated[
    str, Query(min_length=10, max_length=10, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
]


def private_progress(request: Request, response: Response) -> None:
    require_loopback(request, "Progress requires a local connection", gateway=compose_gateway())
    origin = request.headers.get("origin")
    if origin is not None and origin != str(request.base_url).rstrip("/"):
        raise HTTPException(403, "Cross-origin progress requests are unavailable")
    response.headers["Cache-Control"] = "no-store"


@app.get("/analytics/progress", dependencies=[Depends(private_progress)])
def progress_summary(
    db: DB, clock: Clock, start: ProgressDate | None = None, end: ProgressDate | None = None
) -> ProgressSummary:
    try:
        start_date = date.fromisoformat(start) if start is not None else None
        end_date = date.fromisoformat(end) if end is not None else None
    except ValueError as exc:
        raise HTTPException(422, "Invalid calendar date") from exc
    if start_date is not None and end_date is not None and start_date > end_date:
        raise HTTPException(422, "start must be on or before end")
    return summarize_progress(db, start_date, end_date, normalize_utc(clock()).date())


@app.get(
    "/study/next",
    response_model=StudyCardPrompt,
    responses={204: {"description": "No card due today"}},
)
def study_next(
    db: DB,
    clock: Clock,
    deck_id: int = Query(gt=0),
    kind: Kind | None = None,
    remediation_only: bool = Query(False),
):
    require(db, Deck, deck_id)
    today = normalize_utc(clock()).date()
    query = select(Card)
    query = query.join(Card.error_log) if remediation_only else query.outerjoin(Card.error_log)
    query = query.options(contains_eager(Card.error_log)).where(
        Card.deck_id == deck_id, Card.due_date <= today
    )
    if kind is not None:
        query = query.where(Card.kind == kind)
    card = db.scalar(query.order_by(Card.due_date, Card.id).limit(1))
    if card is None:
        return Response(status_code=204)
    return StudyCardPrompt(
        card_id=card.id,
        deck_id=card.deck_id,
        front=card.front,
        kind=card.kind,
        source_label=card.source_label,
        error_id=card.error_id,
        due_date=card.due_date,
        repetitions=card.repetitions,
        interval_days=card.interval_days,
        ease_factor=card.ease_factor,
    )


@app.post("/study/{card_id}/reveal", response_model=StudyCardReveal)
def study_reveal(card_id: int, db: DB):
    card = require(db, Card, card_id)
    return StudyCardReveal(
        card_id=card.id,
        deck_id=card.deck_id,
        back=card.back,
        accepted_answers=card.accepted_answers,
        explanation=card.explanation,
    )


@app.post(
    "/study/{card_id}/audio",
    response_class=Response,
    responses={
        200: {"content": {"audio/mpeg": {"schema": {"type": "string", "format": "binary"}}}},
        403: {"description": "Audio requires a direct loopback connection"},
        404: {"description": "Card not found"},
        409: {"description": "Card is ineligible for listening audio"},
        429: {"description": "Synthesis budget exhausted"},
        503: {"description": "Audio unavailable. Use the reveal endpoint for text-only study."},
    },
)
def study_audio(
    card_id: int, db: DB, request: Request, polly_opt_in: Annotated[Literal["true"], Header()]
):
    require_loopback(request, "Listening audio requires a direct loopback connection")
    card = require(db, Card, card_id)
    if card.kind != "listening" or not 1 <= len(card.back) <= MAX_LISTENING_CHARS:
        raise HTTPException(409, "Card is ineligible for listening audio")
    return reference_audio(card.back)


def reference_audio(text: str) -> Response:
    try:
        audio = listening_audio.get(text)
    except SynthesisLimitReached as exc:
        raise HTTPException(429, "Synthesis budget exhausted. Reveal for the transcript.") from exc
    except AudioUnavailable as exc:
        raise HTTPException(503, "Audio unavailable. Reveal for the transcript.") from exc
    return Response(audio, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})


def pronunciation_card(db: Session, card_id: int, request: Request) -> Card:
    require_loopback(request, "Pronunciation practice requires a direct loopback connection")
    card = require(db, Card, card_id)
    if (
        card.kind
        not in {"pronunciation", "vocabulary", "sentence", "interview_phrase", "listening"}
        or not 1 <= len(card.back) <= MAX_LISTENING_CHARS
    ):
        raise HTTPException(409, "Card is ineligible for pronunciation practice")
    return card


def recording_key(card: Card) -> RecordingKey:
    return card.id, card.pronunciation_revision


def spoken_key(card: Card) -> RecordingKey:
    return card.id, card.spoken_revision


def clip_etag(audio: bytes) -> str:
    return f'"{sha256(audio).hexdigest()}"'


@app.post("/study/{card_id}/pronunciation/audio", response_class=Response)
def pronunciation_audio(
    card_id: int, db: DB, request: Request, polly_opt_in: Annotated[Literal["true"], Header()]
):
    reference = pronunciation_card(db, card_id, request).back
    db.rollback()
    return reference_audio(reference)


@app.post(
    "/study/{card_id}/pronunciation/recording",
    response_model=PronunciationRecordingOut,
    status_code=201,
)
async def upload_pronunciation_recording(
    card_id: int,
    db: DB,
    request: Request,
    response: Response,
    recording_consent: Annotated[Literal["true"], Header()],
):
    return await store_recording(
        db,
        request,
        response,
        lambda: pronunciation_card(db, card_id, request),
        Card.pronunciation_revision,
        recordings,
    )


async def store_recording(
    db: Session,
    request: Request,
    response: Response,
    load_card: Callable[[], Card],
    revision: InstrumentedAttribute,
    store: RecordingStore,
) -> PronunciationRecordingOut:
    def snapshot() -> RecordingKey:
        try:
            card = load_card()
            return card.id, getattr(card, revision.key)
        finally:
            db.rollback()

    initial = await run_in_threadpool(snapshot)
    media_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
    if media_type not in MEDIA_TYPES:
        raise HTTPException(415, "Unsupported recording media type")
    audio = bytearray()
    async for chunk in request.stream():
        if len(audio) + len(chunk) > MAX_BYTES:
            raise HTTPException(413, "Recording exceeds 512 KiB limit")
        audio.extend(chunk)
    if not audio:
        raise HTTPException(422, "Recording audio must not be empty")
    if await run_in_threadpool(snapshot) != initial:
        raise HTTPException(409, "Card changed during recording upload; retry recording")

    def store_if_current() -> None:
        try:
            # Lock the matching revision through the cache write on both PostgreSQL and SQLite.
            result = db.execute(
                update(Card)
                .where(Card.id == initial[0], revision == initial[1])
                .values({revision.key: revision})
            )
            if result.rowcount != 1:
                raise HTTPException(409, "Card changed during recording upload; retry recording")
            store.put(initial, media_type, bytes(audio))
        finally:
            db.rollback()

    await run_in_threadpool(store_if_current)
    response.headers["ETag"] = clip_etag(bytes(audio))
    return PronunciationRecordingOut(
        card_id=initial[0], media_type=media_type, size_bytes=len(audio), expires_in_seconds=TTL
    )


@app.get("/study/{card_id}/pronunciation/recording", response_class=Response)
def get_pronunciation_recording(card_id: int, db: DB, request: Request):
    clip = recordings.get(recording_key(pronunciation_card(db, card_id, request)))
    if clip is None:
        raise HTTPException(404, "Recording not found")
    return clip_response(clip)


def clip_response(clip: tuple[str, bytes]) -> Response:
    media_type, audio = clip
    return Response(
        audio,
        media_type=media_type,
        headers={"Cache-Control": "no-store", "ETag": clip_etag(audio)},
    )


@app.delete("/study/{card_id}/pronunciation/recording", status_code=204)
def delete_pronunciation_recording(card_id: int, db: DB, request: Request):
    card = pronunciation_card(db, card_id, request)
    return discard_recording(db, recording_key(card), Card.pronunciation_revision, recordings)


def discard_recording(
    db: Session, key: RecordingKey, revision: InstrumentedAttribute, store: RecordingStore
) -> Response:
    # Rotating the revision makes copies cached by other workers unreachable too.
    result = db.execute(
        update(Card)
        .where(Card.id == key[0], revision == key[1])
        .values({revision.key: uuid4().hex})
    )
    db.commit()
    if result.rowcount != 1:
        raise HTTPException(409, "Card changed during recording deletion; retry deletion")
    store.delete(key)
    return Response(status_code=204)


@app.post("/study/{card_id}/pronunciation/compare", response_model=PronunciationCompareOut)
def compare_pronunciation(
    card_id: int, db: DB, request: Request, payload: PronunciationCompareInput
):
    card = pronunciation_card(db, card_id, request)
    return comparison(card, payload, recordings.get(recording_key(card)) is not None)


def spoken_card(db: Session, card_id: int, request: Request) -> Card:
    require_loopback(request, "Spoken drills require a direct loopback connection")
    card = require(db, Card, card_id)
    if card.kind not in SPOKEN_KINDS:
        raise HTTPException(409, "Card is ineligible for spoken drills")
    return card


@app.post(
    "/study/{card_id}/spoken/recording",
    response_model=PronunciationRecordingOut,
    status_code=201,
)
async def upload_spoken_recording(
    card_id: int,
    db: DB,
    request: Request,
    response: Response,
    recording_consent: Annotated[Literal["true"], Header()],
):
    return await store_recording(
        db,
        request,
        response,
        lambda: spoken_card(db, card_id, request),
        Card.spoken_revision,
        spoken_recordings,
    )


# How long replay or transcription waits for a PostgreSQL row lock that a writer holds.
SPOKEN_ROW_LOCK_TIMEOUT_MS = 5000


def read_spoken_card(db: Session, card_id: int):
    """Read the card's spoken state right before its clip is used; None if it is gone.

    PostgreSQL also takes ``FOR SHARE`` on the row until the transaction ends, so a
    deletion or revision change from any worker waits until the clip is no longer in
    use. SQLite has no row locks, so the read ends its transaction at once: no
    database lock is held while the clip is replayed or transcribed, and writes to
    other cards never wait for it. There, the card lock, which also spans worker
    processes, orders the writes instead.
    """
    query = select(Card.spoken_revision, Card.kind, Card.back).where(Card.id == card_id)
    try:
        if db.get_bind().dialect.name == "postgresql":
            db.execute(text(f"SET LOCAL lock_timeout = {SPOKEN_ROW_LOCK_TIMEOUT_MS}"))
            return db.execute(query.with_for_update(read=True)).one_or_none()
        row = db.execute(query).one_or_none()
        db.rollback()
        return row
    except OperationalError as exc:
        db.rollback()
        raise HTTPException(503, "Card is busy. Retry in a moment.") from exc


@contextmanager
def spoken_clip_in_use(db: Session, key: RecordingKey):
    """Yield the cached clip for ``key`` and the card row while the clip is current.

    This worker's cache can still hold a clip that another worker superseded by an
    edit, a deletion of the clip or a deletion of the card. The card lock is taken
    first, then the row is rechecked, and only then is the clip read. The lock is
    held for the whole ``with`` block. Writes that delete the card or rotate its
    spoken revision take the same lock before they commit (``card_write``): in this
    process, and on a SQLite file database in every worker process. On PostgreSQL,
    writes from other workers wait for the row instead. Either way they commit before
    the recheck, which then fails, or wait until the clip is no longer in use.
    """
    with card_locks.hold([key[0]], card_lock_path(db)):
        db.rollback()
        try:
            row = read_spoken_card(db, key[0])
            if row is None:
                # The card was deleted after the first read; its cached clip must not leave.
                raise HTTPException(404, "Card not found")
            current = row.spoken_revision == key[1] and row.kind in SPOKEN_KINDS
            clip = spoken_recordings.get(key) if current else None
            if clip is None:
                raise HTTPException(404, "Recording not found")
            yield clip, row
        finally:
            db.rollback()


class CurrentSpokenClip(Response):
    """Replay that rechecks the clip when the response is sent, not when it is built.

    The clip stays in use from the recheck until the body has been handed to the
    server, so an edit or deletion either commits before the recheck (404) or waits
    until the bytes are out. Nothing is read or captured when the endpoint returns.
    """

    def __init__(self, db: Session, key: RecordingKey):
        super().__init__()
        self.db, self.key = db, key

    async def __call__(self, scope, receive, send):
        use = spoken_clip_in_use(self.db, self.key)
        # Shielded so a cancellation can never discard an entered (locked) clip use.
        with CancelScope(shield=True):
            clip, _ = await run_in_threadpool(use.__enter__)
        try:
            await clip_response(clip)(scope, receive, send)
        finally:
            # Always release the card, even if the client disconnects mid-send.
            with CancelScope(shield=True):
                await run_in_threadpool(use.__exit__, None, None, None)


@app.get("/study/{card_id}/spoken/recording", response_class=Response)
def get_spoken_recording(card_id: int, db: DB, request: Request):
    key = spoken_key(spoken_card(db, card_id, request))
    db.rollback()
    return CurrentSpokenClip(db, key)


@app.delete("/study/{card_id}/spoken/recording", status_code=204)
def delete_spoken_recording(card_id: int, db: DB, request: Request):
    key = spoken_key(spoken_card(db, card_id, request))
    db.rollback()
    with card_write(db, Card.id == card_id):
        # Rotates only the spoken revision, so the pronunciation clip stays replayable.
        return discard_recording(db, key, Card.spoken_revision, spoken_recordings)


TRANSCRIPT = TypeAdapter(PrivateText)


@app.post(
    "/study/{card_id}/spoken/transcribe",
    response_model=SpokenTranscriptOut,
    responses={
        404: {"description": "Card or current recording not found"},
        412: {"description": "Recording changed since it was replayed. Replay it again."},
        428: {"description": "If-Match with the replayed recording's ETag is required"},
        503: {"description": "Transcription disabled or failed. Type the transcript instead."},
    },
)
def transcribe_spoken_recording(
    card_id: int,
    db: DB,
    request: Request,
    response: Response,
    transcriber: OptionalTranscriber,
    transcription_opt_in: Annotated[Literal["true"], Header()],
    if_match: Annotated[str | None, Header()] = None,
):
    card = spoken_card(db, card_id, request)
    if transcriber is None:
        raise HTTPException(503, "Transcription unavailable. Type your transcript instead.")
    key = spoken_key(card)
    db.rollback()
    # The clip is used only while the card and this exact revision still exist. See
    # docs/SPOKEN_DRILLS.md for the guarantees across workers on each database.
    with spoken_clip_in_use(db, key) as (clip, current):
        # Bind the opt-in to the exact bytes the learner replayed: the ETag is computed
        # from the clip that would be sent, so a replaced clip never leaves.
        if if_match is None:
            raise HTTPException(428, "Send If-Match with the ETag of the recording you replayed")
        # Header values are decoded as Latin-1; compare bytes so non-ASCII values fail.
        sent = if_match.strip().encode("latin-1", "replace")
        if not compare_digest(sent, clip_etag(clip[1]).encode("ascii")):
            raise HTTPException(412, "Recording changed since you replayed it. Replay it again.")
        try:
            transcript = TRANSCRIPT.validate_python(transcriber.transcribe(*clip))
        except (TranscriptionUnavailable, OSError, ValidationError) as exc:
            raise HTTPException(503, "Transcription failed. Type your transcript instead.") from exc
        # A call in flight cannot be recalled. If the card changed meanwhile (possible
        # only from a write that bypasses the API on SQLite), discard the transcript.
        if db.scalar(select(Card.spoken_revision).where(Card.id == key[0])) != key[1]:
            raise HTTPException(
                409, "Card changed during transcription. The transcript was discarded."
            )
        terms = check_terms(current.kind, current.back, transcript)
    response.headers["Cache-Control"] = "no-store"
    return SpokenTranscriptOut(
        card_id=key[0], provider=transcriber.name, transcript=transcript, check_terms=terms
    )


@app.post("/study/{card_id}/spoken/feedback", response_model=SpokenFeedbackOut)
def spoken_drill_feedback(
    card_id: int, payload: SpokenFeedbackInput, db: DB, request: Request, response: Response
):
    if not payload.transcript_reviewed:
        raise HTTPException(422, "Review and correct the transcript before requesting feedback")
    if payload.save_error_draft and not payload.consent:
        raise HTTPException(422, "Consent is required to store the transcript as an error draft")
    card = spoken_card(db, card_id, request)
    kind, prompt = card.kind, card.front
    response.headers["Cache-Control"] = "no-store"
    result = SpokenFeedbackOut(
        card_id=card_id,
        kind=kind,
        prompt=prompt,
        transcript=payload.transcript,
        feedback=spoken_feedback(kind, prompt, payload.transcript),
    )
    if payload.save_error_draft:
        result.error_suggestion = create_error_suggestion(
            db,
            answer=payload.transcript,
            prompt=prompt,
            category="star" if kind == "behavioral" else "technical",
        )
    return result


@app.post("/study/{card_id}/grade", response_model=ReviewOut, status_code=201)
def study_grade(card_id: int, payload: StudyGradeInput, db: DB, clock: Clock):
    return record_review(db, card_id, payload.quality, clock)


def require_template(template_id: str):
    template = TEMPLATES_BY_ID.get(template_id)
    if template is None:
        raise HTTPException(404, "Template not found")
    return template


@app.get("/templates", response_model=list[StudyTemplateOut])
def list_templates():
    return STUDY_TEMPLATES


@app.get("/templates/{template_id}", response_model=StudyTemplateOut)
def get_template(template_id: str):
    return require_template(template_id)


@app.post("/templates/{template_id}/cards", response_model=CardOut, status_code=201)
def create_card_from_template(template_id: str, payload: TemplateCardInput, db: DB, clock: Clock):
    lock_personal_write(db)
    template = require_template(template_id)
    require(db, Deck, payload.deck_id)
    today = normalize_utc(clock()).date()
    card = Card(
        deck_id=payload.deck_id,
        front=template.front,
        back=template.back,
        kind=template.kind,
        source_label=f"template:{template.id}",
        explanation=template.explanation,
        due_date=today,
    )
    return save(db, card)


def ensure_unique_source_url(
    db: Session, normalized_url: str | None, exclude_id: int | None = None
) -> None:
    if normalized_url is None:
        return
    query = select(Source.id).where(Source.normalized_url == normalized_url)
    if exclude_id is not None:
        query = query.where(Source.id != exclude_id)
    if db.scalar(query) is not None:
        raise HTTPException(409, "A source with this URL already exists")


def save_source(db: Session, source: Source) -> Source:
    attempted_url = source.normalized_url
    try:
        return save(db, source)
    except IntegrityError as exc:
        db.rollback()
        if attempted_url is not None:
            raise HTTPException(409, "A source with this URL already exists") from exc
        raise


def lock_draft(db: Session, model, identifier: int, action: str, label: str):
    lock_personal_write(db)
    row = db.scalar(select(model).where(model.id == identifier).with_for_update())
    if row is None:
        raise HTTPException(404, f"{model.__name__} not found")
    if row.status != "draft":
        raise HTTPException(409, f"Cannot {action} {label} in '{row.status}' status")
    return row


def lock_draft_source(db: Session, source_id: int, action: str) -> Source:
    return lock_draft(db, Source, source_id, action, "source")


@app.post("/sources", response_model=SourceOut, status_code=201)
def create_source(payload: SourceInput, db: DB):
    normalized_url = payload.normalized_url
    ensure_unique_source_url(db, normalized_url)
    source = Source(
        label=payload.label,
        url=payload.url,
        normalized_url=normalized_url,
        excerpt=payload.excerpt,
        status="draft",
    )
    return save_source(db, source)


@app.get("/sources", response_model=list[SourceOut])
def list_sources(
    db: DB,
    status: SourceStatus | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
):
    query = select(Source).order_by(Source.id)
    if status is not None:
        query = query.where(Source.status == status)
    return db.scalars(query.offset(offset).limit(limit)).all()


@app.get("/sources/{source_id}", response_model=SourceOut)
def get_source(source_id: int, db: DB):
    return require(db, Source, source_id)


@app.put("/sources/{source_id}", response_model=SourceOut)
def update_source(source_id: int, payload: SourceInput, db: DB):
    try:
        source = lock_draft_source(db, source_id, "edit")
        normalized_url = payload.normalized_url
        ensure_unique_source_url(db, normalized_url, exclude_id=source_id)
        source.label = payload.label
        source.url = payload.url
        source.normalized_url = normalized_url
        source.excerpt = payload.excerpt
        return save_source(db, source)
    except Exception:
        db.rollback()
        raise


@app.delete("/sources/{source_id}", status_code=204)
def delete_source(source_id: int, db: DB):
    lock_personal_write(db)
    db.delete(require(db, Source, source_id))
    db.commit()
    return Response(status_code=204)


@app.post("/sources/{source_id}/discard", response_model=SourceOut)
def discard_source(source_id: int, db: DB):
    try:
        source = lock_draft_source(db, source_id, "discard")
        source.status = "discarded"
        return save(db, source)
    except Exception:
        db.rollback()
        raise


@app.post("/sources/{source_id}/approve", response_model=SourceApproveOut, status_code=201)
def approve_source(source_id: int, payload: SourceApproveInput, db: DB, clock: Clock):
    try:
        source = lock_draft_source(db, source_id, "approve")
        require(db, Deck, payload.deck_id)
        today = normalize_utc(clock()).date()
        card = Card(
            deck_id=payload.deck_id,
            front=payload.front,
            back=payload.back,
            kind=payload.kind,
            source_label=source.label,
            source_id=source.id,
            accepted_answers=payload.accepted_answers,
            explanation=payload.explanation,
            due_date=today,
        )
        source.status = "approved"
        db.add(card)
        db.flush()
        result = SourceApproveOut(
            source=SourceOut.model_validate(source),
            card=CardOut.model_validate(card),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return result


@app.post("/errors", response_model=ErrorLogOut, status_code=201)
def create_error(payload: ErrorLogInput, db: DB):
    return save(db, ErrorLog(**payload.model_dump(), status="draft"))


@app.get("/errors", response_model=list[ErrorLogOut])
def list_errors(
    db: DB,
    status: ErrorStatus | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=100),
):
    query = select(ErrorLog).order_by(ErrorLog.id)
    if status is not None:
        query = query.where(ErrorLog.status == status)
    return db.scalars(query.offset(offset).limit(limit)).all()


# Register static paths before /errors/{error_id}.
@app.post("/errors/suggest", response_model=ErrorSuggestionOut, status_code=201)
def suggest_error(payload: ErrorSuggestionInput, db: DB):
    return create_error_suggestion(
        db,
        answer=payload.answer,
        prompt=payload.prompt,
        category=payload.category,
        corrected=payload.corrected,
        rationale=payload.rationale,
    )


def create_error_suggestion(
    db: Session,
    *,
    answer: str,
    prompt: str | None,
    category: ErrorCategory,
    corrected: str | None = None,
    rationale: str | None = None,
) -> ErrorSuggestionOut:
    try:
        draft = build_remediation_draft(
            answer=answer,
            prompt=prompt,
            category=category,
            corrected=corrected,
            rationale=rationale,
        )
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if not uses_local_postgres(db):
        raise HTTPException(403, "Interview suggestions require a local PostgreSQL database")
    err = save(
        db,
        ErrorLog(
            attempted=draft.attempted,
            corrected=draft.corrected,
            rationale=draft.rationale,
            status="draft",
        ),
    )
    return ErrorSuggestionOut(
        error=ErrorLogOut.model_validate(err),
        suggested_card=SuggestedCardOut(
            front=f"Correct: {draft.attempted}",
            back=draft.corrected,
            kind=draft.suggested_kind,
            explanation=draft.rationale,
        ),
    )


@app.get("/errors/export", response_model=ErrorExportOut)
def export_errors(
    db: DB,
    clock: Clock,
    status: ErrorStatus | None = None,
    offset: int = Query(0, ge=0),
    limit: int = Query(100, ge=1, le=1000),
):
    query = select(ErrorLog).options(joinedload(ErrorLog.card)).order_by(ErrorLog.id)
    if status is not None:
        query = query.where(ErrorLog.status == status)
    rows = db.scalars(query.offset(offset).limit(limit)).all()
    items = [
        ErrorExportItemOut(
            id=row.id,
            attempted=row.attempted,
            corrected=row.corrected,
            rationale=row.rationale,
            status=row.status,
            card_id=row.card.id if row.card is not None else None,
            card=ErrorExportCardOut.model_validate(row.card) if row.card is not None else None,
        )
        for row in rows
    ]
    return ErrorExportOut(exported_at=normalize_utc(clock()), count=len(items), items=items)


@app.get("/errors/{error_id}", response_model=ErrorLogOut)
def get_error(error_id: int, db: DB):
    return require(db, ErrorLog, error_id)


@app.put("/errors/{error_id}", response_model=ErrorLogOut)
def update_error(error_id: int, payload: ErrorLogInput, db: DB):
    try:
        err = lock_draft(db, ErrorLog, error_id, "edit", "error")
        err.attempted = payload.attempted
        err.corrected = payload.corrected
        err.rationale = payload.rationale
        return save(db, err)
    except Exception:
        db.rollback()
        raise


@app.delete("/errors/{error_id}", status_code=204)
def delete_error(error_id: int, db: DB, delete_card: bool = Query(False)):
    predicate = ErrorLog.id == error_id
    try:
        with card_write(db, deleted_cards(ErrorLog, predicate) if delete_card else None):
            err = db.scalar(select(ErrorLog).where(predicate).with_for_update())
            if err is None:
                raise HTTPException(404, "ErrorLog not found")
            if delete_card:
                delete_rows(db, ErrorLog, predicate)
            else:
                db.delete(err)
                db.commit()
    except Exception:
        db.rollback()
        raise
    return Response(status_code=204)


@app.post("/errors/{error_id}/discard", response_model=ErrorLogOut)
def discard_error(error_id: int, db: DB):
    try:
        err = lock_draft(db, ErrorLog, error_id, "discard", "error")
        err.status = "discarded"
        return save(db, err)
    except Exception:
        db.rollback()
        raise


@app.post("/errors/{error_id}/approve", response_model=ErrorApproveOut, status_code=201)
def approve_error(error_id: int, payload: ErrorApproveInput, db: DB, clock: Clock):
    try:
        err = lock_draft(db, ErrorLog, error_id, "approve", "error")
        require(db, Deck, payload.deck_id)
        front = payload.front if payload.front is not None else f"Correct: {err.attempted}"
        back = payload.back if payload.back is not None else err.corrected
        kind = (
            payload.kind
            if "kind" in payload.model_fields_set
            else ("behavioral" if err.rationale.startswith(STAR_PREFIX) else payload.kind)
        )
        explanation = (
            payload.explanation if "explanation" in payload.model_fields_set else err.rationale
        )
        try:
            card_input = CardInput(
                deck_id=payload.deck_id,
                front=front,
                back=back,
                kind=kind,
                source_label=f"error:{err.id}",
                accepted_answers=payload.accepted_answers,
                explanation=explanation,
            )
        except ValidationError as exc:
            raise HTTPException(422, "; ".join(e["msg"] for e in exc.errors())) from exc
        today = normalize_utc(clock()).date()
        card = Card(**card_input.model_dump(), due_date=today)
        err.status = "approved"
        err.card = card
        db.add(card)
        db.flush()
        result = ErrorApproveOut(
            error=ErrorLogOut.model_validate(err),
            card=CardOut.model_validate(card),
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return result
