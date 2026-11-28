"""Bind generated approvals to the original deck and consume each draft once."""

from uuid import uuid4

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("decks", sa.Column("incarnation", sa.String(32), nullable=True))
    decks = sa.table("decks", sa.column("id"), sa.column("incarnation"))
    conn = op.get_bind()
    for deck_id in conn.scalars(sa.select(decks.c.id)).all():
        conn.execute(decks.update().where(decks.c.id == deck_id).values(incarnation=uuid4().hex))
    op.create_table(
        "generated_approvals",
        sa.Column("draft_id", sa.String(32), primary_key=True),
        sa.Column(
            "deck_id", sa.Integer(), sa.ForeignKey("decks.id", ondelete="CASCADE"), nullable=False
        ),
    )


def downgrade():
    conn = op.get_bind()
    if conn.dialect.name == "postgresql":
        conn.execute(sa.text("LOCK TABLE generated_approvals IN ACCESS EXCLUSIVE MODE"))
    elif conn.dialect.name == "sqlite":
        conn.exec_driver_sql("BEGIN IMMEDIATE")
    if conn.scalar(sa.text("SELECT 1 FROM generated_approvals LIMIT 1")):
        raise RuntimeError("Downgrade 0007 would delete generated card approval records.")
    op.drop_table("generated_approvals")
    op.drop_column("decks", "incarnation")
