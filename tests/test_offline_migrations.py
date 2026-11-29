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
        assert db.execute("SELECT version_num FROM alembic_version").fetchone() == ("0007",)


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
            alembic(url, "check")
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
