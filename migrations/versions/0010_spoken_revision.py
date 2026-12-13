"""Identify the card revision that a temporary spoken-drill recording belongs to.

The column is NOT NULL so a missing card can never be confused with a stored
revision. Existing rows are backfilled with a random revision per card, and
every row inserted later without a value gets its own random revision too, so a
card re-created with a reused ID never shares a revision with the deleted one.

PostgreSQL evaluates a volatile column default per row, both for the existing
rows when the column is added and for later inserts. SQLite cannot add a column
with a non-constant default, so the column gets the placeholder default ``'0'``
and a trigger replaces it in the same statement that inserts the row.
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
        return
    op.add_column(
        "cards",
        sa.Column("spoken_revision", sa.String(32), nullable=False, server_default="0"),
    )
    op.execute(f"UPDATE cards SET spoken_revision = {SQLITE_REVISION}")
    op.execute(
        f"CREATE TRIGGER {SQLITE_TRIGGER} AFTER INSERT ON cards"
        " FOR EACH ROW WHEN NEW.spoken_revision = '0' BEGIN"
        f" UPDATE cards SET spoken_revision = {SQLITE_REVISION} WHERE id = NEW.id; END"
    )


def downgrade():
    if context.get_context().dialect.name != "postgresql":
        op.execute(f"DROP TRIGGER IF EXISTS {SQLITE_TRIGGER}")
    op.drop_column("cards", "spoken_revision")
