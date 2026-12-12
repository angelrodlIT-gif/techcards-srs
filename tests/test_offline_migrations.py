import os
import sqlite3
import subprocess
from uuid import uuid4

import pytest
import sqlalchemy as sa


def alembic(url, *args):
    return subprocess.check_output(
        ["alembic", *args], env={**os.environ, "DATABASE_URL": url}, text=True
    )


def test_sqlite_offline_upgrade_to_head(tmp_path):
    path = tmp_path / "head.sqlite"
    sql = alembic(f"sqlite:///{path}", "upgrade", "head", "--sql")
    with sqlite3.connect(path) as db:
        db.executescript(sql)
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0010",)


def test_sqlite_offline_personal_data_round_trip(tmp_path):
    snapshots = []
    for offline in (False, True):
        path = tmp_path / f"{offline}.sqlite"
        url = f"sqlite:///{path}"
        alembic(url, "upgrade", "0006")
        with sqlite3.connect(path) as db:
            db.execute("INSERT INTO decks VALUES (42, 'Deck', '')")
            db.execute("INSERT INTO error_logs VALUES (4, 'Wrong', 'Right', 'Reason', 'draft', 99)")

        with sqlite3.connect(path) as db:
            upgrade = alembic(url, "upgrade", "0006:0007", "--sql")
            downgrade = alembic(url, "downgrade", "0007:0006", "--sql")
            if offline:
                db.execute("PRAGMA foreign_keys=ON")
                db.executescript(upgrade)
            else:
                alembic(url, "upgrade", "0007")
            assert db.execute("SELECT card_id, legacy_card_id FROM error_logs").fetchone() == (
                None,
                99,
            )
            assert db.execute("SELECT seq FROM sqlite_sequence WHERE name='cards'").fetchone() == (
                99,
            )
            before = list(db.iterdump())
            if offline:
                with pytest.raises(sqlite3.IntegrityError, match="would lose personal data"):
                    db.executescript(downgrade)
            else:
                with pytest.raises(subprocess.CalledProcessError):
                    alembic(url, "downgrade", "0006")
            assert list(db.iterdump()) == before

            db.execute("UPDATE error_logs SET legacy_card_id = NULL")
            db.commit()
            if offline:
                db.executescript(downgrade)
            else:
                alembic(url, "downgrade", "0006")
            assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0006",)
            snapshots.append([" ".join(line.split()) for line in db.iterdump()])
    assert snapshots[0] == snapshots[1]


def test_postgres_offline_personal_data_round_trip(db_engine):
    if db_engine.dialect.name != "postgresql":
        pytest.skip("Requires the disposable PostgreSQL test database")

    schema = f"offline_{uuid4().hex}"
    url = db_engine.url.update_query_dict({"options": f"-csearch_path={schema}"})
    url = url.render_as_string(hide_password=False)
    with db_engine.begin() as db:
        db.execute(sa.schema.CreateSchema(schema))
    try:
        with db_engine.connect() as db:
            db.exec_driver_sql(f"SET search_path TO {schema}")
            db.commit()
            alembic(url, "upgrade", "0006")
            db.exec_driver_sql("INSERT INTO decks VALUES (42, 'Deck', '')")
            db.exec_driver_sql(
                "INSERT INTO cards (id, deck_id, front, back, kind, repetitions, interval_days,"
                " ease_factor, due_date)"
                " VALUES (99, 42, 'Front', 'Back', 'basic', 0, 0, 2.5, CURRENT_DATE)"
            )
            db.commit()

            upgrade = alembic(url, "upgrade", "0006:0007", "--sql")
            downgrade = alembic(url, "downgrade", "0007:0006", "--sql")
            db.exec_driver_sql(upgrade)
            db.commit()
            assert db.exec_driver_sql("SELECT id, deck_id, legacy_deck_id FROM cards").one() == (
                99,
                42,
                None,
            )
            db.exec_driver_sql("UPDATE cards SET legacy_deck_id = 42")
            db.commit()
            with pytest.raises(sa.exc.DBAPIError, match="would lose personal data"):
                db.exec_driver_sql(downgrade)
            db.rollback()
            assert (
                db.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one() == "0007"
            )
            assert db.exec_driver_sql("SELECT legacy_deck_id FROM cards").scalar_one() == 42
            db.exec_driver_sql("UPDATE cards SET legacy_deck_id = NULL")
            db.commit()
            db.exec_driver_sql(downgrade)
            db.commit()
            assert (
                db.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one() == "0006"
            )
            assert db.exec_driver_sql("SELECT id, deck_id, front, back FROM cards").one() == (
                99,
                42,
                "Front",
                "Back",
            )
            db.rollback()
            db.exec_driver_sql("RESET search_path")
            db.commit()
    finally:
        with db_engine.begin() as db:
            db.execute(sa.schema.DropSchema(schema, cascade=True))


def apply_offline_sql(db, url, *args):
    sql = alembic(url, *args, "--sql")
    if db.dialect.name == "sqlite":
        db.connection.driver_connection.executescript(sql)
    else:
        db.exec_driver_sql(sql)
    db.commit()


@pytest.mark.parametrize("dialect", ["sqlite", "postgresql"])
def test_generated_review_offline_matches_online(tmp_path, db_engine, dialect):
    if dialect == "postgresql" and db_engine.dialect.name != dialect:
        pytest.skip("Requires the disposable PostgreSQL test database")

    snapshots = []
    for offline in (False, True):
        if dialect == "sqlite":
            engine = sa.create_engine(f"sqlite:///{tmp_path / f'generated-{offline}.sqlite'}")
        else:
            schema = f"offline_{uuid4().hex}"
            with db_engine.begin() as db:
                db.execute(sa.schema.CreateSchema(schema))
            engine = sa.create_engine(
                db_engine.url.update_query_dict({"options": f"-csearch_path={schema}"})
            )

        try:
            url = engine.url.render_as_string(hide_password=False)
            with engine.connect() as db:
                if offline:
                    apply_offline_sql(db, url, "upgrade", "head")
                    alembic(url, "check")
                    apply_offline_sql(db, url, "downgrade", "0010:0007")
                else:
                    alembic(url, "upgrade", "0007")

                db.exec_driver_sql(
                    "INSERT INTO decks (id, name, description) VALUES "
                    "(42, 'First', ''), (43, 'Second', '')"
                )
                db.commit()
                if offline:
                    apply_offline_sql(db, url, "upgrade", "0007:0008")
                else:
                    alembic(url, "upgrade", "0008")

                decks = db.exec_driver_sql(
                    "SELECT id, name, incarnation FROM decks ORDER BY id"
                ).all()
                assert len({row.incarnation for row in decks}) == 2
                for row in decks:
                    assert len(row.incarnation) == 32
                    assert row.incarnation == row.incarnation.lower()
                    assert int(row.incarnation, 16) >= 0
                db.exec_driver_sql("INSERT INTO generated_approvals VALUES ('receipt', 42)")
                db.commit()

                if offline:
                    with pytest.raises(
                        sa.exc.DBAPIError if dialect == "postgresql" else sqlite3.IntegrityError,
                        match="would delete generated card approval records",
                    ):
                        apply_offline_sql(db, url, "downgrade", "0008:0007")
                    db.rollback()
                else:
                    with pytest.raises(subprocess.CalledProcessError):
                        alembic(url, "downgrade", "0007")
                assert db.exec_driver_sql("SELECT * FROM generated_approvals").one() == (
                    "receipt",
                    42,
                )
                assert (
                    db.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one()
                    == "0008"
                )
                assert (
                    db.exec_driver_sql("SELECT id, name, incarnation FROM decks ORDER BY id").all()
                    == decks
                )

                db.exec_driver_sql("DELETE FROM generated_approvals")
                db.commit()
                if offline:
                    apply_offline_sql(db, url, "downgrade", "0008:0007")
                else:
                    alembic(url, "downgrade", "0007")
                assert (
                    db.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one()
                    == "0007"
                )
                assert not sa.inspect(db).has_table("generated_approvals")
                snapshots.append(db.exec_driver_sql("SELECT * FROM decks ORDER BY id").all())
                db.commit()
                if offline:
                    apply_offline_sql(db, url, "upgrade", "0007:0008")
                else:
                    alembic(url, "upgrade", "0008")
                alembic(url, "upgrade", "head")
                alembic(url, "check")
        finally:
            engine.dispose()
            if dialect == "postgresql":
                with db_engine.begin() as db:
                    db.execute(sa.schema.DropSchema(schema, cascade=True))

    assert snapshots[0] == snapshots[1] == [(42, "First", ""), (43, "Second", "")]


@pytest.mark.parametrize("offline", [False, True])
@pytest.mark.parametrize("dialect", ["sqlite", "postgresql"])
def test_interviews_migration_round_trip(tmp_path, db_engine, offline, dialect):
    schema = None
    if dialect == "sqlite":
        engine = sa.create_engine(f"sqlite:///{tmp_path / 'interviews.sqlite'}")
    else:
        if db_engine.dialect.name != dialect:
            pytest.skip("Requires the disposable PostgreSQL test database")
        schema = f"offline_{uuid4().hex}"
        with db_engine.begin() as db:
            db.execute(sa.schema.CreateSchema(schema))
        engine = sa.create_engine(
            db_engine.url.update_query_dict({"options": f"-csearch_path={schema}"})
        )

    def migrate(db, direction, start, end):
        if offline:
            apply_offline_sql(db, url, direction, f"{start}:{end}")
        else:
            alembic(url, direction, end)

    try:
        url = engine.url.render_as_string(hide_password=False)
        alembic(url, "upgrade", "0008")
        with engine.connect() as db:
            migrate(db, "upgrade", "0008", "0009")
            # The models describe head, so check there and step back to 0009.
            alembic(url, "upgrade", "head")
            alembic(url, "check")
            alembic(url, "downgrade", "0009")
            db.exec_driver_sql(
                "INSERT INTO interview_sessions VALUES "
                "('sample', 'cloud_support', NULL, '2026-11-29 12:00:00', FALSE, '[]')"
            )
            db.commit()
            error = sa.exc.DBAPIError if dialect == "postgresql" else sqlite3.IntegrityError
            if offline:
                with pytest.raises(error, match="would delete interview sessions"):
                    migrate(db, "downgrade", "0009", "0008")
            else:
                with pytest.raises(subprocess.CalledProcessError):
                    migrate(db, "downgrade", "0009", "0008")
            db.rollback()
            assert db.exec_driver_sql("SELECT id FROM interview_sessions").scalar_one() == "sample"
            assert db.exec_driver_sql("SELECT version_num FROM alembic_version").scalar_one() == (
                "0009"
            )
            db.exec_driver_sql("DELETE FROM interview_sessions")
            db.commit()
            migrate(db, "downgrade", "0009", "0008")
            assert not sa.inspect(db).has_table("interview_sessions")
            db.commit()
            migrate(db, "upgrade", "0008", "0009")
            assert db.exec_driver_sql("SELECT count(*) FROM interview_sessions").scalar_one() == 0
    finally:
        engine.dispose()
        if schema is not None:
            with db_engine.begin() as db:
                db.execute(sa.schema.DropSchema(schema, cascade=True))


@pytest.mark.parametrize("offline", [False, True])
def test_spoken_revision_migration_round_trip(tmp_path, offline):
    path = tmp_path / f"spoken-{offline}.sqlite"
    url = f"sqlite:///{path}"
    alembic(url, "upgrade", "0009")
    with sqlite3.connect(path) as db:
        db.execute(
            "INSERT INTO decks (id, name, description, incarnation) VALUES (1, 'D', '', 'a')"
        )
        db.execute(
            "INSERT INTO cards (id, deck_id, front, back, kind, repetitions, interval_days,"
            " ease_factor, due_date) VALUES (7, 1, 'F', 'B', 'basic', 0, 0, 2.5, CURRENT_DATE)"
        )

    def migrate(direction, start, end):
        if offline:
            with sqlite3.connect(path) as db:
                db.executescript(alembic(url, direction, f"{start}:{end}", "--sql"))
        else:
            alembic(url, direction, end)

    def columns():
        with sqlite3.connect(path) as db:
            return {row[1] for row in db.execute("PRAGMA table_info(cards)")}

    migrate("upgrade", "0009", "0010")
    alembic(url, "check")
    assert "spoken_revision" in columns()
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT id, front, spoken_revision FROM cards").fetchall() == [
            (7, "F", None)
        ]
    migrate("downgrade", "0010", "0009")
    assert "spoken_revision" not in columns()
    with sqlite3.connect(path) as db:
        assert db.execute("SELECT id, front FROM cards").fetchall() == [(7, "F")]
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0009",)
