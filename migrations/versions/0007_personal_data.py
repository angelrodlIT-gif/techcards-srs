"""Preserve personal data and prevent SQLite from recycling its identifiers."""

import sqlalchemy as sa
from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None

CHECKS = {
    "cards": "repetitions >= 0 AND interval_days >= 0 AND ease_factor >= 1.3",
    "reviews": "quality >= 0 AND quality <= 5",
    "sources": "status IN ('draft', 'approved', 'discarded')",
    "error_logs": "status IN ('draft', 'approved', 'discarded')",
}
LEGACY_LINKS = {"cards": "deck_id", "reviews": "card_id", "error_logs": "card_id"}
TABLES = ("decks", "sources", "cards", "reviews", "error_logs")


def sqlite_high_water(connection):
    bounds = {
        table: connection.exec_driver_sql(f"SELECT coalesce(max(id), 0) FROM {table}").scalar_one()
        for table in TABLES
    }
    if connection.dialect.has_table(connection, "sqlite_sequence"):
        for table, seq in connection.exec_driver_sql("SELECT name, seq FROM sqlite_sequence"):
            if table in bounds:
                bounds[table] = max(bounds[table], seq)
    for table, columns in {
        "decks": (("cards", "deck_id"),),
        "cards": (("reviews", "card_id"), ("error_logs", "card_id")),
    }.items():
        for child, column in columns:
            greatest = connection.exec_driver_sql(
                f"SELECT coalesce(max({column}), 0) FROM {child}"
            ).scalar_one()
            bounds[table] = max(bounds[table], greatest)
    return bounds


def require_lossless_downgrade(connection, sqlite):
    if not sqlite:
        # Exclude writes between checking the data and dropping its columns.
        connection.exec_driver_sql("SELECT pg_advisory_xact_lock(1626040207)")
        connection.exec_driver_sql("LOCK TABLE cards, reviews, error_logs IN ACCESS EXCLUSIVE MODE")

    checks = [(table, f"legacy_{column} IS NOT NULL") for table, column in LEGACY_LINKS.items()]
    checks += [("cards", "source_id IS NOT NULL"), ("error_logs", "created_at IS NOT NULL")]
    if sqlite:
        # Re-upgrading detaches active SQLite links. Also 0006 requires deck_id and card_id.
        checks += [("cards", "1 = 1"), ("reviews", "1 = 1"), ("error_logs", "card_id IS NOT NULL")]
    else:
        checks += [("cards", "deck_id IS NULL"), ("reviews", "card_id IS NULL")]

    for table, predicate in checks:
        if connection.exec_driver_sql(f"SELECT 1 FROM {table} WHERE {predicate} LIMIT 1").first():
            raise RuntimeError(
                "Downgrade from 0007 would lose personal data or relationships. "
                "Restore the pre-0007 backup to return to the legacy schema."
            )


def migrate(upgrading):
    connection = op.get_bind()
    sqlite = connection.dialect.name == "sqlite"
    bounds = sqlite_high_water(connection) if sqlite else {}
    if not upgrading:
        require_lossless_downgrade(connection, sqlite)

    for table in TABLES:
        if not sqlite and table not in LEGACY_LINKS:
            continue
        checks = (sa.CheckConstraint(CHECKS[table]),) if sqlite and table in CHECKS else ()
        with op.batch_alter_table(
            table,
            recreate="always" if sqlite else "auto",
            table_args=checks,
            table_kwargs={"sqlite_autoincrement": True} if sqlite else {},
        ) as batch:
            column = LEGACY_LINKS.get(table)
            if column:
                if upgrading:
                    batch.add_column(sa.Column(f"legacy_{column}", sa.Integer()))
                else:
                    batch.drop_column(f"legacy_{column}")
                if table != "error_logs":
                    batch.alter_column(column, existing_type=sa.Integer(), nullable=upgrading)
            if table == "cards":
                if upgrading:
                    batch.add_column(sa.Column("source_id", sa.Integer()))
                    batch.create_foreign_key(
                        "fk_cards_source_id", "sources", ["source_id"], ["id"], ondelete="SET NULL"
                    )
                    batch.create_index("ix_cards_source_id", ["source_id"])
                else:
                    batch.drop_index("ix_cards_source_id")
                    batch.drop_constraint("fk_cards_source_id", type_="foreignkey")
                    batch.drop_column("source_id")
            if table == "error_logs":
                if upgrading:
                    batch.add_column(sa.Column("created_at", sa.DateTime(timezone=True)))
                else:
                    batch.drop_column("created_at")

    if sqlite:
        if upgrading:
            # Even a matching parent ID can belong to a different incarnation.
            for table, column in LEGACY_LINKS.items():
                connection.exec_driver_sql(
                    f"UPDATE {table} SET legacy_{column} = {column}, {column} = NULL"
                )
        for table, bound in bounds.items():
            connection.execute(
                sa.text("DELETE FROM sqlite_sequence WHERE name = :table"), {"table": table}
            )
            connection.execute(
                sa.text("INSERT INTO sqlite_sequence (name, seq) VALUES (:table, :bound)"),
                {"table": table, "bound": bound},
            )
        if connection.exec_driver_sql("PRAGMA foreign_key_check").first():
            raise RuntimeError("Personal data migration left an invalid foreign key")


def upgrade():
    migrate(upgrading=True)


def downgrade():
    migrate(upgrading=False)
