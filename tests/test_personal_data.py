"""Regression tests for stale personal-data selectors."""

import pytest

from app.personal_data import MODELS


@pytest.mark.parametrize(
    "table", [model.__table__ for model in MODELS.values()], ids=lambda table: table.name
)
def test_sqlite_personal_ids_have_persistent_high_water_mark(table, db_engine):
    if db_engine.dialect.name != "sqlite":
        pytest.skip("SQLite allocation policy")
    with db_engine.connect() as db:
        ddl = db.exec_driver_sql(
            "SELECT sql FROM sqlite_master WHERE name = ?", (table.name,)
        ).scalar_one()
    assert "AUTOINCREMENT" in ddl


def test_saved_card_export_cannot_delete_replacement(client):
    deck = client.post("/decks", json={"name": "Disposable"}).json()
    payload = {"deck_id": deck["id"], "front": "Question", "back": "Answer"}
    first = client.post("/cards", json=payload).json()
    exported = client.get("/personal-data/export").json()["data"]["cards"][0]
    assert exported["id"] == first["id"]
    path = f"/personal-data/cards/{exported['id']}"
    assert client.delete(path).status_code == 204
    replacement = client.post("/cards", json=payload).json()
    assert client.delete(path).status_code == 404
    assert client.get(f"/cards/{replacement['id']}").status_code == 200


@pytest.mark.parametrize("resource", ["sources", "errors"])
def test_pending_approval_cannot_follow_replacement(client, monkeypatch, resource):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    import app.main as api

    deck = client.post("/decks", json={"name": "Disposable"}).json()
    draft = (
        {"label": "Draft"}
        if resource == "sources"
        else {"attempted": "A", "corrected": "B", "rationale": "Example"}
    )
    original = client.post(f"/{resource}", json=draft).json()
    target = f"/{resource}/{original['id']}"
    approval = {"deck_id": deck["id"], "front": "Question", "back": "Answer"}
    ready, resume = Event(), Event()
    lock = api.lock_personal_write

    def pause_first_write(db):
        if not ready.is_set():
            ready.set()
            assert resume.wait(5)
        lock(db)

    monkeypatch.setattr(api, "lock_personal_write", pause_first_write)
    with ThreadPoolExecutor(max_workers=1) as worker:
        pending = worker.submit(client.post, f"{target}/approve", json=approval)
        try:
            assert ready.wait(5)
            assert client.delete(target).status_code == 204
            replacement = client.post(f"/{resource}", json=draft).json()
        finally:
            resume.set()
        assert pending.result(timeout=5).status_code == 404
    new_path = f"/{resource}/{replacement['id']}"
    assert client.get(new_path).json()["status"] == "draft"
    assert client.post(f"{new_path}/approve", json=approval).status_code == 201
    assert client.delete(f"{target}?delete_card=true").status_code == 404
    assert client.get(new_path).json()["status"] == "approved"
    assert len(client.get("/cards").json()) == 1


def test_saved_review_export_after_retention(client):
    deck = client.post("/decks", json={"name": "Disposable"}).json()
    card = client.post(
        "/cards", json={"deck_id": deck["id"], "front": "Question", "back": "Answer"}
    ).json()
    payload = {"card_id": card["id"], "quality": 4}
    assert client.post("/reviews", json=payload).status_code == 201
    rows = client.get("/personal-data/export").json()["data"]["reviews"]
    old_id = rows[0]["id"]
    assert (
        client.post(
            "/personal-data/retention",
            json={"collection": "reviews", "before": "2099-01-01T00:00:00Z"},
        ).json()["matched"]
        == 1
    )
    current = client.post("/reviews", json=payload).json()
    assert current["id"] > old_id
    assert client.delete(f"/personal-data/reviews/{old_id}").status_code == 404
    assert [r["id"] for r in client.get("/personal-data/export").json()["data"]["reviews"]] == [
        current["id"]
    ]


def test_migration_keeps_unverified_history_and_backup(tmp_path, monkeypatch):
    import sqlite3

    from alembic import command
    from alembic.config import Config
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine

    from app import db as app_db
    from app.config import get_settings
    from app.main import app

    path = tmp_path / "legacy.db"
    restored = tmp_path / "restored.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{path}")
    get_settings.cache_clear()
    cfg = Config("alembic.ini")
    try:
        command.upgrade(cfg, "0006")
        with sqlite3.connect(path) as db, sqlite3.connect(restored) as backup:
            db.executescript("""
                INSERT INTO decks VALUES (1, 'Original', '');
                INSERT INTO cards
                    (id, deck_id, front, back, kind, repetitions,
                     interval_days, ease_factor, due_date)
                VALUES (1, 1, 'Original card', 'A', 'vocabulary', 0, 0, 2.5, '2026-01-01');
                INSERT INTO reviews VALUES (1, 1, 4, '2026-01-01', 1, 2.5, 1, '2026-01-02');
                INSERT INTO error_logs VALUES (1, 'A', 'B', 'C', 'approved', 1);
                DELETE FROM decks WHERE id = 1;
                INSERT INTO decks (name, description) VALUES ('Successor', '');
                DELETE FROM cards WHERE id = 1;
                INSERT INTO cards
                    (deck_id, front, back, kind, repetitions, interval_days, ease_factor, due_date)
                VALUES (1, 'Successor card', 'B', 'vocabulary', 0, 0, 2.5, '2026-01-01'),
                       (60, 'Orphaned card', 'B', 'vocabulary', 0, 0, 2.5, '2026-01-01');
            """)
            db.backup(backup)
        command.upgrade(cfg, "head")
        command.check(cfg)
        engine = create_engine(f"sqlite:///{path}")
        monkeypatch.setattr(app_db, "get_engine", lambda: engine)
        try:
            with TestClient(app) as client:
                response = client.get("/analytics/learning")
            assert response.status_code == 200
            summary = response.json()
            assert summary["reviews"]["recall"] == {"numerator": 1, "denominator": 1}
            assert summary["practice"]["sessions"] == 1
            assert summary["practice"]["first_review_cancun_date"] == "2025-12-31"
            assert summary["reviews"]["lapse"] == {"numerator": 0, "denominator": 0}
            assert summary["error_correction"]["first_review_recall"] == {
                "numerator": 0,
                "denominator": 0,
            }
        finally:
            engine.dispose()
        with sqlite3.connect(path) as db:
            db.execute("PRAGMA foreign_keys=ON")
            assert db.execute(
                "SELECT deck_id, legacy_deck_id FROM cards ORDER BY id"
            ).fetchall() == [(None, 1), (None, 60)]
            assert db.execute("SELECT card_id, legacy_card_id FROM error_logs").fetchall() == [
                (None, 1)
            ]
            assert db.execute("DELETE FROM decks WHERE id = 1").rowcount == 1
            assert db.execute("DELETE FROM cards WHERE id = 1").rowcount == 1
            assert db.execute("SELECT card_id, legacy_card_id FROM reviews").fetchall() == [
                (None, 1)
            ]
            deck = db.execute("INSERT INTO decks (name, description) VALUES ('New', '')")
            assert deck.lastrowid > 60
        with pytest.raises(RuntimeError, match="pre-0007 backup"):
            command.downgrade(cfg, "0006")
        with sqlite3.connect(restored) as backup:
            assert backup.execute("SELECT version_num FROM alembic_version").fetchone() == ("0006",)
            assert backup.execute("SELECT card_id FROM reviews").fetchall() == [(1,)]
        monkeypatch.setenv("DATABASE_URL", f"sqlite:///{restored}")
        get_settings.cache_clear()
        command.upgrade(cfg, "head")
        with sqlite3.connect(restored) as backup:
            assert backup.execute("SELECT id FROM cards ORDER BY id").fetchall() == [(1,), (2,)]
            assert backup.execute("SELECT card_id, legacy_card_id FROM reviews").fetchall() == [
                (None, 1)
            ]
    finally:
        get_settings.cache_clear()


def test_postgres_deletion_retention_and_approval_share_first_lock(client, db_engine):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    from sqlalchemy import event

    if db_engine.dialect.name != "postgresql":
        pytest.skip("PostgreSQL lock ordering")
    deck_id = client.post("/decks", json={"name": "Disposable"}).json()["id"]
    error = {"attempted": "A", "corrected": "B", "rationale": "Example"}
    old_id = client.post("/errors", json=error).json()["id"]
    new_id = client.post("/errors", json=error).json()["id"]
    assert client.post(f"/errors/{old_id}/approve", json={"deck_id": deck_id}).status_code == 201

    contenders = Barrier(4)

    def before_statement(conn, cursor, statement, parameters, context, executemany):
        if not conn.info.get("first_personal_statement"):
            conn.info["first_personal_statement"] = True
            assert statement == "SELECT pg_advisory_xact_lock(1626040207)"
            contenders.wait(8)

    with db_engine.connect() as holder:
        holder.exec_driver_sql("SELECT pg_advisory_xact_lock(1626040207)")
        event.listen(db_engine, "before_cursor_execute", before_statement)
        try:
            with ThreadPoolExecutor(max_workers=3) as workers:
                try:
                    delete = workers.submit(client.delete, f"/decks/{deck_id}")
                    retain = workers.submit(
                        client.post,
                        "/personal-data/retention",
                        json={"collection": "error_logs", "before": "2099-01-01T00:00:00Z"},
                    )
                    approve = workers.submit(
                        client.post, f"/errors/{new_id}/approve", json={"deck_id": deck_id}
                    )
                    contenders.wait(8)
                    assert not any(job.done() for job in (delete, retain, approve))
                finally:
                    holder.rollback()
                assert delete.result(timeout=8).status_code == 204
                assert retain.result(timeout=8).json()["matched"] == 2
                assert approve.result(timeout=8).status_code in {201, 404}
        finally:
            event.remove(db_engine, "before_cursor_execute", before_statement)
    assert client.get("/cards").json() == []
    assert client.get("/errors").json() == []


def test_personal_source_deletion_follows_verified_provenance(client):
    deck = client.post("/decks", json={"name": "Disposable"}).json()
    first = client.post("/sources", json={"label": "Same label"}).json()
    second = client.post("/sources", json={"label": "Same label"}).json()
    payload = {"deck_id": deck["id"], "front": "Question", "back": "Answer"}
    for source in (first, second):
        assert client.post(f"/sources/{source['id']}/approve", json=payload).status_code == 201
    assert client.delete(f"/personal-data/sources/{first['id']}").status_code == 204
    assert [
        card["source_id"] for card in client.get("/personal-data/export").json()["data"]["cards"]
    ] == [second["id"]]


def test_export_keeps_one_snapshot_while_deck_is_deleted(client, db_engine):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    from sqlalchemy import event

    if db_engine.dialect.name == "sqlite":
        if db_engine.url.database in {None, "", ":memory:"}:
            pytest.skip("A concurrent snapshot requires separate connections")
        with db_engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA journal_mode=WAL").scalar_one() == "wal"

    deck_id = client.post("/decks", json={"name": "Disposable"}).json()["id"]
    assert (
        client.post(
            "/cards", json={"deck_id": deck_id, "front": "Question", "back": "Answer"}
        ).status_code
        == 201
    )
    ready, resume = Event(), Event()

    def after_statement(conn, cursor, statement, parameters, context, executemany):
        if "FROM decks ORDER BY decks.id" in statement:
            ready.set()
            assert resume.wait(5)

    event.listen(db_engine, "after_cursor_execute", after_statement)
    try:
        with ThreadPoolExecutor(max_workers=1) as worker:
            pending = worker.submit(client.get, "/personal-data/export")
            try:
                assert ready.wait(5)
                assert client.delete(f"/decks/{deck_id}").status_code == 204
            finally:
                resume.set()
            snapshot = pending.result(timeout=5).json()["data"]
    finally:
        event.remove(db_engine, "after_cursor_execute", after_statement)
    assert [deck["id"] for deck in snapshot["decks"]] == [deck_id]
    assert [card["deck_id"] for card in snapshot["cards"]] == [deck_id]
    assert client.get("/cards").json() == []


def test_sqlite_migration_round_trip_preserves_deleted_id_high_water(tmp_path, monkeypatch):
    import sqlite3

    from alembic import command
    from alembic.config import Config

    from app.config import get_settings

    path = tmp_path / "round-trip.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite:///{path}")
    get_settings.cache_clear()
    cfg = Config("alembic.ini")
    try:
        command.upgrade(cfg, "head")
        with sqlite3.connect(path) as db:
            old = db.execute("INSERT INTO decks (name, description) VALUES ('Old', '')").lastrowid
            db.execute("DELETE FROM decks")
        command.downgrade(cfg, "0006")
        command.upgrade(cfg, "head")
        command.check(cfg)
        with sqlite3.connect(path) as db:
            new = db.execute("INSERT INTO decks (name, description) VALUES ('New', '')").lastrowid
            assert new > old
    finally:
        get_settings.cache_clear()


@pytest.mark.parametrize("risk", ["source", "created_at", "deck", "review", "error"])
def test_downgrade_rejects_loss_without_modifying_data(client, db_engine, monkeypatch, risk):
    from alembic import command
    from alembic.config import Config
    from sqlalchemy import text

    from app.config import get_settings

    sqlite = db_engine.dialect.name == "sqlite"
    if sqlite and db_engine.url.database in {None, "", ":memory:"}:
        pytest.skip("Alembic needs a separate connection to the same database")
    if not sqlite and risk in {"deck", "review", "error"}:
        pytest.skip("Only SQLite must detach these links on re-upgrade")
    source = client.post("/sources", json={"label": "Disposable"}).json()
    deck = client.post("/decks", json={"name": "Disposable"}).json()
    card_data = {"deck_id": deck["id"], "front": "Question", "back": "Answer"}
    if risk == "source":
        assert client.post(f"/sources/{source['id']}/approve", json=card_data).status_code == 201
    if risk in {"created_at", "error"}:
        err = client.post(
            "/errors", json={"attempted": "A", "corrected": "B", "rationale": "Example"}
        ).json()
        if risk == "error":
            assert (
                client.post(
                    f"/errors/{err['id']}/approve", json={"deck_id": deck["id"]}
                ).status_code
                == 201
            )
    if risk in {"deck", "review"}:
        card = client.post("/cards", json=card_data).json()
        if risk == "review":
            assert (
                client.post("/reviews", json={"card_id": card["id"], "quality": 4}).status_code
                == 201
            )
    with db_engine.begin() as db:
        if risk == "error":
            db.execute(text("UPDATE error_logs SET created_at = NULL"))
    before = client.get("/personal-data/export").json()
    monkeypatch.setenv("DATABASE_URL", db_engine.url.render_as_string(hide_password=False))
    get_settings.cache_clear()
    cfg = Config("alembic.ini")
    try:
        command.stamp(cfg, "head")
        with pytest.raises(RuntimeError, match="pre-0007 backup"):
            command.downgrade(cfg, "0006")
        assert client.get("/personal-data/export").json() == before
        command.check(cfg)
    finally:
        with db_engine.begin() as db:
            db.execute(text("DROP TABLE IF EXISTS alembic_version"))
        get_settings.cache_clear()
