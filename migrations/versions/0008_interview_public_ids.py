"""Give existing and future interview rows public IDs independent of database sequences."""

from uuid import uuid4

import sqlalchemy as sa
from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None

TABLES = ("interview_sessions", "interview_turns")


def lock_interview_tables(connection):
    if connection.dialect.name == "sqlite":
        if not connection.connection.driver_connection.in_transaction:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
    elif connection.dialect.name == "postgresql":
        connection.exec_driver_sql(
            "LOCK TABLE interview_sessions, interview_turns IN ACCESS EXCLUSIVE MODE"
        )


def preserved_checks(connection, name):
    if connection.dialect.name != "sqlite":
        return ()
    return tuple(
        sa.CheckConstraint(check["sqltext"])
        for check in sa.inspect(connection).get_check_constraints(name)
        if check["name"] is None
    )


def upgrade():
    connection = op.get_bind()
    lock_interview_tables(connection)
    for name in TABLES:
        op.add_column(name, sa.Column("public_id", sa.Uuid()))
        table = sa.table(name, sa.column("id", sa.Integer()), sa.column("public_id", sa.Uuid()))
        ids = connection.scalars(sa.select(table.c.id)).all()
        if ids:
            connection.execute(
                table.update()
                .where(table.c.id == sa.bindparam("row_id"))
                .values(public_id=sa.bindparam("handle")),
                [{"row_id": row_id, "handle": uuid4()} for row_id in ids],
            )
        with op.batch_alter_table(
            name,
            table_args=preserved_checks(connection, name),
            table_kwargs={"sqlite_autoincrement": True},
        ) as batch:
            batch.alter_column("public_id", existing_type=sa.Uuid(), nullable=False)
            batch.create_unique_constraint(f"uq_{name}_public_id", ["public_id"])


def downgrade():
    connection = op.get_bind()
    lock_interview_tables(connection)
    for name in TABLES:
        if connection.scalar(sa.select(sa.literal(1)).select_from(sa.table(name)).limit(1)):
            raise RuntimeError("Cannot downgrade with interview data. Remove sessions first.")

    for name in reversed(TABLES):
        with op.batch_alter_table(
            name,
            table_args=preserved_checks(connection, name),
            table_kwargs={"sqlite_autoincrement": True},
        ) as batch:
            batch.drop_constraint(f"uq_{name}_public_id", type_="unique")
            batch.drop_column("public_id")
