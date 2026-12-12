"""Identify the card revision associated with a local spoken-drill recording."""

import sqlalchemy as sa
from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("cards", sa.Column("spoken_revision", sa.String(32), nullable=True))


def downgrade():
    op.drop_column("cards", "spoken_revision")
