"""Identify the card revision associated with a local spoken-drill recording.

The column is NOT NULL so a missing card can never be confused with a stored
revision. Existing rows are backfilled with a random revision per card.
"""

import sqlalchemy as sa
from alembic import context, op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None

BACKFILL = {
    "sqlite": "lower(hex(randomblob(16)))",
    "postgresql": "md5(random()::text || clock_timestamp()::text || id::text)",
}


def upgrade():
    op.add_column(
        "cards",
        sa.Column("spoken_revision", sa.String(32), nullable=False, server_default="0"),
    )
    op.execute(f"UPDATE cards SET spoken_revision = {BACKFILL[context.get_context().dialect.name]}")


def downgrade():
    op.drop_column("cards", "spoken_revision")
