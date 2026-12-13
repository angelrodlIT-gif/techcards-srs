"""Identify the card revision that each temporary recording belongs to.

Adds ``cards.spoken_revision`` for spoken-drill clips and makes the existing
``cards.pronunciation_revision`` NOT NULL. Both columns are NOT NULL so a missing
card, or a card re-created with a reused ID, can never be confused with a stored
revision. Rows without a revision are backfilled with a random revision per card,
and every row inserted later without a value gets its own random revision too.

PostgreSQL evaluates a volatile column default per row, both for the existing
rows when the column is added and for later inserts. SQLite cannot add a column
with a non-constant default or change a column's nullability in place, so each
column gets the placeholder default ``'0'`` and a trigger replaces it in the
same statement that inserts the row. The NOT NULL pronunciation column is built
next to the old one, filled from it, and renamed over it.
"""

import sqlalchemy as sa
from alembic import context, op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None

POSTGRES_REVISION = "replace(CAST(gen_random_uuid() AS TEXT), '-', '')"
SQLITE_REVISION = "lower(hex(randomblob(16)))"
SQLITE_TRIGGER = "cards_spoken_revision_default"
SQLITE_PRONUNCIATION_TRIGGER = "cards_pronunciation_revision_default"


def sqlite_default_trigger(name, column):
    op.execute(
        f"CREATE TRIGGER {name} AFTER INSERT ON cards"
        f" FOR EACH ROW WHEN NEW.{column} = '0' BEGIN"
        f" UPDATE cards SET {column} = {SQLITE_REVISION} WHERE id = NEW.id; END"
    )


def sqlite_replace_pronunciation_column(not_null):
    if not_null:
        definition = "VARCHAR(32) NOT NULL DEFAULT '0'"
        value = f"coalesce(pronunciation_revision, {SQLITE_REVISION})"
    else:
        definition, value = "VARCHAR(32)", "pronunciation_revision"
    op.execute(f"ALTER TABLE cards ADD COLUMN pronunciation_revision_new {definition}")
    op.execute(f"UPDATE cards SET pronunciation_revision_new = {value}")
    op.execute("ALTER TABLE cards DROP COLUMN pronunciation_revision")
    op.execute(
        "ALTER TABLE cards RENAME COLUMN pronunciation_revision_new TO pronunciation_revision"
    )


def upgrade():
    if context.get_context().dialect.name == "postgresql":
        op.add_column(
            "cards",
            sa.Column(
                "spoken_revision",
                sa.String(32),
                nullable=False,
                server_default=sa.text(POSTGRES_REVISION),
            ),
        )
        op.execute(
            f"UPDATE cards SET pronunciation_revision = {POSTGRES_REVISION}"
            " WHERE pronunciation_revision IS NULL"
        )
        op.alter_column(
            "cards",
            "pronunciation_revision",
            existing_type=sa.String(32),
            nullable=False,
            server_default=sa.text(POSTGRES_REVISION),
        )
        return
    sqlite_replace_pronunciation_column(not_null=True)
    op.add_column(
        "cards",
        sa.Column("spoken_revision", sa.String(32), nullable=False, server_default="0"),
    )
    op.execute(f"UPDATE cards SET spoken_revision = {SQLITE_REVISION}")
    sqlite_default_trigger(SQLITE_TRIGGER, "spoken_revision")
    sqlite_default_trigger(SQLITE_PRONUNCIATION_TRIGGER, "pronunciation_revision")


def downgrade():
    if context.get_context().dialect.name == "postgresql":
        op.alter_column(
            "cards",
            "pronunciation_revision",
            existing_type=sa.String(32),
            nullable=True,
            server_default=None,
        )
    else:
        op.execute(f"DROP TRIGGER IF EXISTS {SQLITE_PRONUNCIATION_TRIGGER}")
        op.execute(f"DROP TRIGGER IF EXISTS {SQLITE_TRIGGER}")
        sqlite_replace_pronunciation_column(not_null=False)
    op.drop_column("cards", "spoken_revision")
