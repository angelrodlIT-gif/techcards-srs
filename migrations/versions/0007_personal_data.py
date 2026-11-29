"""Preserve personal data and prevent SQLite from recycling its identifiers."""

import sqlalchemy as sa
from alembic import context, op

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


HIGH_WATER_LINKS = {
    "decks": (("cards", "deck_id"),),
    "cards": (("reviews", "card_id"), ("error_logs", "card_id")),
}
LOSS_MESSAGE = "Downgrade from 0007 would lose personal data or relationships"


def sqlite_high_water(connection):
    bounds = {
        table: connection.exec_driver_sql(f"SELECT coalesce(max(id), 0) FROM {table}").scalar_one()
        for table in TABLES
    }
    if connection.dialect.has_table(connection, "sqlite_sequence"):
        for table, seq in connection.exec_driver_sql("SELECT name, seq FROM sqlite_sequence"):
            if table in bounds:
                bounds[table] = max(bounds[table], seq)
    for table, columns in HIGH_WATER_LINKS.items():
        for child, column in columns:
            greatest = connection.exec_driver_sql(
                f"SELECT coalesce(max({column}), 0) FROM {child}"
            ).scalar_one()
            bounds[table] = max(bounds[table], greatest)
    return bounds


def downgrade_checks(sqlite):
    checks = [(table, f"legacy_{column} IS NOT NULL") for table, column in LEGACY_LINKS.items()]
    checks += [("cards", "source_id IS NOT NULL"), ("error_logs", "created_at IS NOT NULL")]
    if sqlite:
        # Re-upgrading detaches active SQLite links. Also 0006 requires deck_id and card_id.
        checks += [("cards", "1 = 1"), ("reviews", "1 = 1"), ("error_logs", "card_id IS NOT NULL")]
    else:
        checks += [("cards", "deck_id IS NULL"), ("reviews", "card_id IS NULL")]

    return checks


def require_lossless_downgrade(connection, sqlite):
    if not sqlite:
        # Exclude writes between checking the data and dropping its columns.
        connection.exec_driver_sql("SELECT pg_advisory_xact_lock(1626040207)")
        connection.exec_driver_sql("LOCK TABLE cards, reviews, error_logs IN ACCESS EXCLUSIVE MODE")

    for table, predicate in downgrade_checks(sqlite):
        if connection.exec_driver_sql(f"SELECT 1 FROM {table} WHERE {predicate} LIMIT 1").first():
            raise RuntimeError(
                f"{LOSS_MESSAGE}. Restore the pre-0007 backup to return to the legacy schema."
            )


def sqlite_copy_tables(upgrading):
    # Freeze the input schema of each direction for Alembic's reflection-free batch copy.
    metadata = sa.MetaData()
    definitions = {
        "decks": [
            sa.Column("name", sa.String(120), nullable=False),
            sa.Column("description", sa.Text(), nullable=False),
        ],
        "sources": [
            sa.Column("label", sa.String(255), nullable=False),
            sa.Column("url", sa.String(2048)),
            sa.Column("normalized_url", sa.String(2048)),
            sa.Column("excerpt", sa.Text()),
            sa.Column("status", sa.String(20), nullable=False),
        ],
        "cards": [
            sa.Column(
                "deck_id",
                sa.Integer(),
                sa.ForeignKey("decks.id", ondelete="CASCADE"),
                nullable=not upgrading,
            ),
            sa.Column("front", sa.Text(), nullable=False),
            sa.Column("back", sa.Text(), nullable=False),
            sa.Column("kind", sa.String(30), nullable=False),
            sa.Column("repetitions", sa.Integer(), nullable=False),
            sa.Column("interval_days", sa.Integer(), nullable=False),
            sa.Column("ease_factor", sa.Double(), nullable=False),
            sa.Column("due_date", sa.Date(), nullable=False),
            sa.Column("source_label", sa.String(255)),
            sa.Column("accepted_answers", sa.JSON()),
            sa.Column("explanation", sa.Text()),
            sa.Column("pronunciation_revision", sa.String(32)),
        ],
        "reviews": [
            sa.Column(
                "card_id",
                sa.Integer(),
                sa.ForeignKey("cards.id", ondelete="CASCADE"),
                nullable=not upgrading,
            ),
            sa.Column("quality", sa.Integer(), nullable=False),
            sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("interval_days", sa.Integer(), nullable=False),
            sa.Column("ease_factor", sa.Double(), nullable=False),
            sa.Column("repetitions", sa.Integer(), nullable=False),
            sa.Column("due_date", sa.Date(), nullable=False),
        ],
        "error_logs": [
            sa.Column("attempted", sa.Text(), nullable=False),
            sa.Column("corrected", sa.Text(), nullable=False),
            sa.Column("rationale", sa.Text(), nullable=False),
            sa.Column("status", sa.String(20), nullable=False),
            sa.Column("card_id", sa.Integer(), sa.ForeignKey("cards.id", ondelete="SET NULL")),
        ],
    }
    for name, columns in definitions.items():
        if not upgrading and name in LEGACY_LINKS:
            columns.append(sa.Column(f"legacy_{LEGACY_LINKS[name]}", sa.Integer()))
        if not upgrading and name == "cards":
            columns.append(sa.Column("source_id", sa.Integer()))
            columns.append(
                sa.ForeignKeyConstraint(
                    ["source_id"], ["sources.id"], name="fk_cards_source_id", ondelete="SET NULL"
                )
            )
        if not upgrading and name == "error_logs":
            columns.append(sa.Column("created_at", sa.DateTime(timezone=True)))
        sa.Table(name, metadata, sa.Column("id", sa.Integer(), primary_key=True), *columns)

    cards, reviews = metadata.tables["cards"], metadata.tables["reviews"]
    sa.Index("ix_cards_deck_due", cards.c.deck_id, cards.c.due_date)
    sa.Index("ix_reviews_card_id", reviews.c.card_id)
    for table, column in (("sources", "normalized_url"), ("error_logs", "card_id")):
        key = metadata.tables[table].c[column]
        sa.Index(f"uq_{table}_{column}", key, unique=True, sqlite_where=key.is_not(None))
    if not upgrading:
        sa.Index("ix_cards_source_id", cards.c.source_id)
    return metadata.tables


def sqlite_assert_empty(query, message):
    op.execute(f'CREATE TEMP TABLE _0007_guard (ok INTEGER CONSTRAINT "{message}" CHECK (ok = 1))')
    op.execute(f"INSERT OR ROLLBACK INTO _0007_guard SELECT 0 WHERE EXISTS ({query})")
    op.execute("DROP TABLE _0007_guard")


def offline_downgrade_guard(sqlite):
    query = " UNION ALL ".join(
        f"SELECT 1 FROM {table} WHERE {predicate}" for table, predicate in downgrade_checks(sqlite)
    )
    if sqlite:
        sqlite_assert_empty(query, LOSS_MESSAGE)
    else:
        op.execute("SELECT pg_advisory_xact_lock(1626040207)")
        op.execute("LOCK TABLE cards, reviews, error_logs IN ACCESS EXCLUSIVE MODE")
        op.execute(
            f"""
            DO $$ BEGIN
                IF EXISTS ({query}) THEN
                    RAISE EXCEPTION '{LOSS_MESSAGE}. Restore the pre-0007 backup.';
                END IF;
            END $$;
        """.strip().removesuffix(";")
        )


def snapshot_sqlite_high_water():
    # Ensure sqlite_sequence exists even when upgrading an untouched 0006 database.
    op.execute("CREATE TABLE _0007_sequence (id INTEGER PRIMARY KEY AUTOINCREMENT)")
    op.execute("DROP TABLE _0007_sequence")
    op.execute("CREATE TEMP TABLE _0007_bounds (name TEXT PRIMARY KEY, seq INTEGER NOT NULL)")
    for table in TABLES:
        values = [
            f"SELECT coalesce(max(id), 0) AS value FROM {table}",
            f"SELECT seq FROM sqlite_sequence WHERE name = '{table}'",
        ]
        values.extend(
            f"SELECT max({column}) FROM {child}"
            for child, column in HIGH_WATER_LINKS.get(table, ())
        )
        union = " UNION ALL ".join(values)
        op.execute(f"INSERT INTO _0007_bounds SELECT '{table}', max(value) FROM ({union})")


def migrate(upgrading):
    offline = context.is_offline_mode()
    sqlite = context.get_context().dialect.name == "sqlite"
    connection = None if offline else op.get_bind()
    bounds = sqlite_high_water(connection) if sqlite and not offline else {}
    if not upgrading:
        if offline:
            offline_downgrade_guard(sqlite)
        else:
            require_lossless_downgrade(connection, sqlite)
    copy_tables = sqlite_copy_tables(upgrading) if sqlite and offline else {}
    if sqlite and offline:
        snapshot_sqlite_high_water()

    for table in TABLES:
        if not sqlite and table not in LEGACY_LINKS:
            continue
        checks = (sa.CheckConstraint(CHECKS[table]),) if sqlite and table in CHECKS else ()
        with op.batch_alter_table(
            table,
            recreate="always" if sqlite else "auto",
            copy_from=copy_tables.get(table),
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
                op.execute(f"UPDATE {table} SET legacy_{column} = {column}, {column} = NULL")
        if offline:
            op.execute("DELETE FROM sqlite_sequence WHERE name IN (SELECT name FROM _0007_bounds)")
            op.execute("INSERT INTO sqlite_sequence (name, seq) SELECT name, seq FROM _0007_bounds")
            op.execute("DROP TABLE _0007_bounds")
            sqlite_assert_empty(
                "SELECT 1 FROM pragma_foreign_key_check",
                "Personal data migration left an invalid foreign key",
            )
            return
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
