from collections import defaultdict
from datetime import UTC, date, datetime
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import case, func, select
from sqlalchemy.orm import Session

from app.learning import CANCUN, OutcomeCount
from app.models import Card, ErrorLog, Review


class FormatProgress(BaseModel):
    kind: str
    recall: OutcomeCount


class TopicProgress(BaseModel):
    deck_id: int | None
    recall: OutcomeCount


class RecurringError(BaseModel):
    error_ids: list[int]


class ProgressSummary(BaseModel):
    start: date | None
    end: date | None
    date_timezone: Literal["America/Cancun"] = "America/Cancun"
    due_as_of: date
    due: OutcomeCount
    by_format: list[FormatProgress]
    by_topic: list[TopicProgress]
    recurring_errors: list[RecurringError]


def summarize_progress(
    db: Session, start: date | None, end: date | None, today: date
) -> ProgressSummary:
    def in_window(timestamp: datetime | None) -> bool:
        if timestamp is None:
            return False
        day = timestamp.replace(tzinfo=timestamp.tzinfo or UTC).astimezone(CANCUN).date()
        return (start is None or start <= day) and (end is None or day <= end)

    due, total = db.execute(
        select(func.count(case((Card.due_date <= today, 1))), func.count()).select_from(Card)
    ).one()

    formats: dict[str, OutcomeCount] = defaultdict(OutcomeCount)
    topics: dict[int | None, OutcomeCount] = defaultdict(OutcomeCount)
    for kind, deck_id, quality, reviewed_at in db.execute(
        select(Card.kind, Card.deck_id, Review.quality, Review.reviewed_at).join(
            Card, Review.card_id == Card.id
        )
    ):
        if type(quality) is not int or not 0 <= quality <= 5 or not in_window(reviewed_at):
            continue
        for outcome in (formats[kind], topics[deck_id]):
            outcome.denominator += 1
            outcome.numerator += quality >= 3

    pairs: dict[tuple[str, str], list[int]] = defaultdict(list)
    for error_id, attempted, corrected, created_at in db.execute(
        select(ErrorLog.id, ErrorLog.attempted, ErrorLog.corrected, ErrorLog.created_at)
        .where(ErrorLog.status.in_(("draft", "approved")))
        .order_by(ErrorLog.id)
    ):
        if in_window(created_at):
            pairs[attempted, corrected].append(error_id)

    return ProgressSummary(
        start=start,
        end=end,
        due_as_of=today,
        due=OutcomeCount(numerator=due, denominator=total),
        by_format=[
            FormatProgress(kind=kind, recall=recall) for kind, recall in sorted(formats.items())
        ],
        by_topic=[
            TopicProgress(deck_id=deck_id, recall=topics[deck_id])
            for deck_id in sorted(topics, key=lambda value: (value is None, value))
        ],
        recurring_errors=[RecurringError(error_ids=ids) for ids in pairs.values() if len(ids) > 1],
    )
