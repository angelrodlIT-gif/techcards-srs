"""Store each interview and its ordered turns as one session."""

import sqlalchemy as sa
from alembic import context, op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None

LOSS_MESSAGE = "Downgrade 0009 would delete interview sessions"


def upgrade():
    op.create_table(
        "interview_sessions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("role", sa.String(30), nullable=False),
        sa.Column("source_id", sa.Integer(), sa.ForeignKey("sources.id", ondelete="SET NULL")),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("completed", sa.Boolean(), nullable=False),
        sa.Column("turns", sa.JSON(), nullable=False),
    )
    op.create_index("ix_interview_sessions_source_id", "interview_sessions", ["source_id"])


def downgrade():
    dialect = context.get_context().dialect.name
    if dialect == "postgresql":
        op.execute("LOCK TABLE interview_sessions IN ACCESS EXCLUSIVE MODE")

    if context.is_offline_mode():
        if dialect == "sqlite":
            op.execute(
                "CREATE TEMP TABLE _0009_guard "
                f'(ok INTEGER CONSTRAINT "{LOSS_MESSAGE}" CHECK (ok = 1))'
            )
            op.execute(
                "INSERT OR ROLLBACK INTO _0009_guard SELECT 0 "
                "WHERE EXISTS (SELECT 1 FROM interview_sessions)"
            )
            op.execute("DROP TABLE _0009_guard")
        else:
            op.execute(f"""
                DO $$
                BEGIN
                    IF EXISTS (SELECT 1 FROM interview_sessions) THEN
                        RAISE EXCEPTION '{LOSS_MESSAGE}';
                    END IF;
                END $$
            """)
    elif op.get_bind().scalar(sa.text("SELECT 1 FROM interview_sessions LIMIT 1")):
        raise RuntimeError(LOSS_MESSAGE)
    op.drop_table("interview_sessions")
