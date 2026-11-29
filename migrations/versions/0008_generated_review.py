"""Bind generated approvals to the original deck and consume each draft once."""

from uuid import uuid4

import sqlalchemy as sa
from alembic import context, op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None

LOSS_MESSAGE = "Downgrade 0008 would delete generated card approval records"


def upgrade():
    op.add_column("decks", sa.Column("incarnation", sa.String(32), nullable=True))
    if context.is_offline_mode():
        if context.get_context().dialect.name == "sqlite":
            op.execute("UPDATE decks SET incarnation = lower(hex(randomblob(16)))")
        else:
            op.execute("UPDATE decks SET incarnation = replace(gen_random_uuid()::text, '-', '')")
    else:
        decks = sa.table("decks", sa.column("id"), sa.column("incarnation"))
        conn = op.get_bind()
        for deck_id in conn.scalars(sa.select(decks.c.id)).all():
            conn.execute(
                decks.update().where(decks.c.id == deck_id).values(incarnation=uuid4().hex)
            )
    op.create_table(
        "generated_approvals",
        sa.Column("draft_id", sa.String(32), primary_key=True),
        sa.Column(
            "deck_id", sa.Integer(), sa.ForeignKey("decks.id", ondelete="CASCADE"), nullable=False
        ),
    )


def downgrade():
    dialect = context.get_context().dialect.name
    if dialect == "postgresql":
        op.execute("LOCK TABLE generated_approvals IN ACCESS EXCLUSIVE MODE")

    if context.is_offline_mode():
        if dialect == "sqlite":
            op.execute(
                "CREATE TEMP TABLE _0008_guard "
                f'(ok INTEGER CONSTRAINT "{LOSS_MESSAGE}" CHECK (ok = 1))'
            )
            op.execute(
                "INSERT OR ROLLBACK INTO _0008_guard SELECT 0 "
                "WHERE EXISTS (SELECT 1 FROM generated_approvals)"
            )
            op.execute("DROP TABLE _0008_guard")
        else:
            op.execute(
                f"""
                DO $$
                BEGIN
                    IF EXISTS (SELECT 1 FROM generated_approvals) THEN
                        RAISE EXCEPTION '{LOSS_MESSAGE}';
                    END IF;
                END $$
                """.strip()
            )
    elif op.get_bind().scalar(sa.text("SELECT 1 FROM generated_approvals LIMIT 1")):
        raise RuntimeError(f"{LOSS_MESSAGE}.")
    op.drop_table("generated_approvals")
    op.drop_column("decks", "incarnation")
