from datetime import UTC, date, datetime
from uuid import uuid4

from sqlalchemy import JSON, CheckConstraint, Date, DateTime, ForeignKey, Index, String, Text, text
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship
from sqlalchemy.sql.functions import FunctionElement


class RandomRevision(FunctionElement):
    """A random 32-hex value the database computes for every inserted row."""

    type = String(32)
    inherit_cache = True


@compiles(RandomRevision, "sqlite")
def _sqlite_random_revision(_element, _compiler, **_kw):
    return "lower(hex(randomblob(16)))"


@compiles(RandomRevision, "postgresql")
def _postgres_random_revision(_element, _compiler, **_kw):
    return "replace(CAST(gen_random_uuid() AS TEXT), '-', '')"


class Base(DeclarativeBase):
    pass


class Deck(Base):
    __tablename__ = "decks"
    __table_args__ = {"sqlite_autoincrement": True}
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(Text, default="")
    incarnation: Mapped[str | None] = mapped_column(String(32), default=lambda: uuid4().hex)


class GeneratedApproval(Base):
    __tablename__ = "generated_approvals"

    draft_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    deck_id: Mapped[int] = mapped_column(ForeignKey("decks.id", ondelete="CASCADE"))


class Card(Base):
    __tablename__ = "cards"
    __table_args__ = (
        CheckConstraint("repetitions >= 0 AND interval_days >= 0 AND ease_factor >= 1.3"),
        Index("ix_cards_deck_due", "deck_id", "due_date"),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    legacy_deck_id: Mapped[int | None]
    source_id: Mapped[int | None] = mapped_column(
        ForeignKey("sources.id", name="fk_cards_source_id", ondelete="SET NULL"), index=True
    )
    deck_id: Mapped[int | None] = mapped_column(ForeignKey("decks.id", ondelete="CASCADE"))
    front: Mapped[str] = mapped_column(Text)
    back: Mapped[str] = mapped_column(Text)
    kind: Mapped[str] = mapped_column(String(30), default="vocabulary")
    pronunciation_revision: Mapped[str | None] = mapped_column(
        String(32), default=lambda: uuid4().hex
    )
    # Rotated with every edit of the drill prompt, reference, kind or deck, in the same
    # transaction as the edit. Spoken clips are keyed by it, so a clip recorded for an
    # earlier revision is never replayed, transcribed or able to evict a fresh upload.
    # NOT NULL keeps a deleted card (no row) distinct from any stored revision, and the
    # database default gives every row inserted without one (raw SQL included) its own
    # random revision, so a card re-created with a reused ID never matches the old key.
    spoken_revision: Mapped[str] = mapped_column(
        String(32), default=lambda: uuid4().hex, server_default=RandomRevision()
    )
    source_label: Mapped[str | None] = mapped_column(String(255), nullable=True, default=None)
    accepted_answers: Mapped[list[str] | None] = mapped_column(JSON, nullable=True, default=list)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True, default=None)
    repetitions: Mapped[int] = mapped_column(default=0)
    interval_days: Mapped[int] = mapped_column(default=0)
    ease_factor: Mapped[float] = mapped_column(default=2.5)
    due_date: Mapped[date] = mapped_column(Date, default=lambda: datetime.now(UTC).date())
    error_log: Mapped["ErrorLog | None"] = relationship(
        "ErrorLog", back_populates="card", uselist=False
    )

    @property
    def error_id(self) -> int | None:
        return self.error_log.id if self.error_log is not None else None


class Review(Base):
    __tablename__ = "reviews"
    __table_args__ = (
        CheckConstraint("quality >= 0 AND quality <= 5"),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    legacy_card_id: Mapped[int | None]
    card_id: Mapped[int | None] = mapped_column(
        ForeignKey("cards.id", ondelete="CASCADE"), index=True
    )
    quality: Mapped[int]
    reviewed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    interval_days: Mapped[int]
    ease_factor: Mapped[float]
    repetitions: Mapped[int]
    due_date: Mapped[date]


class Source(Base):
    __tablename__ = "sources"
    __table_args__ = (
        CheckConstraint("status IN ('draft', 'approved', 'discarded')"),
        Index(
            "uq_sources_normalized_url",
            "normalized_url",
            unique=True,
            postgresql_where=text("normalized_url IS NOT NULL"),
            sqlite_where=text("normalized_url IS NOT NULL"),
        ),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    label: Mapped[str] = mapped_column(String(255))
    url: Mapped[str | None] = mapped_column(String(2048), nullable=True, default=None)
    normalized_url: Mapped[str | None] = mapped_column(String(2048), nullable=True, default=None)
    excerpt: Mapped[str | None] = mapped_column(Text, nullable=True, default=None)
    status: Mapped[str] = mapped_column(String(20), default="draft")


class ErrorLog(Base):
    __tablename__ = "error_logs"
    __table_args__ = (
        CheckConstraint("status IN ('draft', 'approved', 'discarded')"),
        Index(
            "uq_error_logs_card_id",
            "card_id",
            unique=True,
            postgresql_where=text("card_id IS NOT NULL"),
            sqlite_where=text("card_id IS NOT NULL"),
        ),
        {"sqlite_autoincrement": True},
    )
    id: Mapped[int] = mapped_column(primary_key=True)
    legacy_card_id: Mapped[int | None]
    created_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=lambda: datetime.now(UTC)
    )
    attempted: Mapped[str] = mapped_column(Text)
    corrected: Mapped[str] = mapped_column(Text)
    rationale: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(20), default="draft")
    card_id: Mapped[int | None] = mapped_column(
        ForeignKey("cards.id", ondelete="SET NULL"), nullable=True, default=None
    )
    card: Mapped[Card | None] = relationship("Card", back_populates="error_log")


class InterviewSession(Base):
    __tablename__ = "interview_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    role: Mapped[str] = mapped_column(String(30))
    source_id: Mapped[int | None] = mapped_column(
        ForeignKey("sources.id", ondelete="SET NULL"), index=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    completed: Mapped[bool]
    turns: Mapped[list[dict]] = mapped_column(JSON)
