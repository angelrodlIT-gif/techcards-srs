from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event

import pytest
from sqlalchemy import event
from sqlalchemy.pool import StaticPool

from app import interviews

pytestmark = pytest.mark.usefixtures("private_postgres_logging")
ANSWERS = (
    {"answer": "An ALB 504 means the target is healthy.", "consent": True},
    {
        "answer": "A private subnet needs a direct route to an internet gateway for outbound IPv4.",
        "consent": True,
    },
)
REVIEW = {"decision": "accepted"}


def create_session(client):
    response = client.post("/interviews", json={"role": "cloud_support"})
    assert response.status_code == 201
    session = response.json()
    assert len(session["turns"]) == 3
    return session


def session_paths(session):
    path = f"/interviews/{session['id']}"
    return path, f"{path}/turns/{session['turns'][0]['id']}"


@pytest.fixture
def local_client(client):
    client.headers["Host"] = "localhost"
    return client


@pytest.mark.parametrize("_iteration", range(10))
@pytest.mark.parametrize("db_engine", ["configured", "file"], indirect=True)
def test_duplicate_answer_preserves_winner(local_client, db_engine, monkeypatch, _iteration):
    client = local_client
    original_lock = interviews.lock_personal_write
    shared_connection = isinstance(db_engine.pool, StaticPool)

    original = create_session(client)
    path, turn_path = session_paths(original)
    barrier = Barrier(2)
    first_finished = Event()

    def submit(index):
        try:
            return client.post(f"{turn_path}/answer", json=ANSWERS[index])
        finally:
            first_finished.set()

    def synchronize(db):
        arrival = barrier.wait(timeout=10)
        # StaticPool gives both sessions one pysqlite connection, which can
        # hold only one transaction. Overlap the requests before SQL and
        # hand off the connection after the first response. The file case
        # races the database locks on independent connections in CI.
        if shared_connection and arrival == 1:
            assert first_finished.wait(timeout=10)
        original_lock(db)

    with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=2) as pool:
        patch.setattr(interviews, "lock_personal_write", synchronize)
        responses = list(pool.map(submit, range(2)))

    assert sorted(response.status_code for response in responses) == [200, 409]
    winner_index = next(i for i, response in enumerate(responses) if response.status_code == 200)
    winner = responses[winner_index].json()
    assert winner["answer"] == ANSWERS[winner_index]["answer"]
    assert winner["answer"] in winner["feedback"]["technical_accuracy"]
    original["turns"][0] = winner
    persisted = client.get(path)
    assert persisted.status_code == 200
    assert persisted.json() == original


@pytest.mark.parametrize("in_flight", [None, "answer", "review", "delete"])
def test_deleted_session_ids_cannot_modify_replacement(local_client, monkeypatch, in_flight):
    client = local_client
    original = create_session(client)
    path, turn_path = session_paths(original)

    if in_flight == "review":
        assert client.post(f"{turn_path}/answer", json=ANSWERS[0]).status_code == 200

    def replace_session():
        assert client.delete(path).status_code == 204
        return create_session(client)

    if in_flight:
        paused = Event()
        resume = Event()

        def pause_before_access():
            # The route has started, but holds no connection or write lock.
            paused.set()
            assert resume.wait(timeout=10)

        with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=1) as pool:
            if in_flight == "delete":
                original_erase = interviews.erase_session

                def pause_first_delete(db, session_id):
                    if not paused.is_set():
                        pause_before_access()
                    return original_erase(db, session_id)

                patch.setattr(interviews, "erase_session", pause_first_delete)
                pending = pool.submit(client.delete, path)
            else:
                original_lookup = interviews.locked_session

                def pause_lookup(db, session_id):
                    pause_before_access()
                    return original_lookup(db, session_id)

                patch.setattr(interviews, "locked_session", pause_lookup)
                payload = ANSWERS[0] if in_flight == "answer" else REVIEW
                pending = pool.submit(client.post, f"{turn_path}/{in_flight}", json=payload)
            try:
                assert paused.wait(timeout=10)
                replacement = replace_session()
            finally:
                resume.set()
            assert pending.result(timeout=10).status_code == 404
    else:
        replacement = replace_session()

    assert replacement["id"] != original["id"]
    stale_turns = {turn["id"] for turn in original["turns"]}
    assert stale_turns.isdisjoint(turn["id"] for turn in replacement["turns"])
    for turn in original["turns"]:
        stale = f"{path}/turns/{turn['id']}"
        assert client.post(f"{stale}/answer", json=ANSWERS[1]).status_code == 404
        assert client.post(f"{stale}/review", json=REVIEW).status_code == 404
    assert client.delete(path).status_code == 404
    replacement_path, _ = session_paths(replacement)
    current = client.get(replacement_path)
    assert current.status_code == 200
    assert current.json() == replacement
    for turn in current.json()["turns"]:
        assert all(turn[field] is None for field in ("answer", "feedback", "review"))


@pytest.mark.parametrize("db_engine", ["configured", "file"], indirect=True)
def test_answer_takes_write_lock_before_read(local_client, db_engine):
    sqlite = db_engine.dialect.name == "sqlite"
    _, turn_path = session_paths(create_session(local_client))
    trace = []

    def transaction_active(connection):
        raw = connection.connection.driver_connection
        if sqlite:
            return raw.in_transaction
        return raw.info.transaction_status.name == "INTRANS"

    def record(connection, operation):
        trace.append((operation, connection.get_transaction(), transaction_active(connection)))

    def record_begin(connection):
        record(connection, "SQLAlchemy begin")

    def record_sql(connection, _cursor, statement, *_):
        if statement == "BEGIN IMMEDIATE" or statement.startswith("SELECT pg_advisory_xact_lock("):
            record(connection, "lock")
        elif statement.startswith("SELECT") and "FROM interview_sessions" in statement:
            record(connection, "read")

    event.listen(db_engine, "begin", record_begin)
    # Observe successful SQL execution, so a lock call alone cannot satisfy the test.
    event.listen(db_engine, "after_cursor_execute", record_sql)
    try:
        assert local_client.post(f"{turn_path}/answer", json=ANSWERS[0]).status_code == 200
    finally:
        event.remove(db_engine, "after_cursor_execute", record_sql)
        event.remove(db_engine, "begin", record_begin)

    assert [operation for operation, _, _ in trace] == ["SQLAlchemy begin", "lock", "read"]
    if sqlite:
        assert trace[0][2] is False
    _, lock_transaction, lock_active = trace[1]
    _, read_transaction, read_active = trace[2]
    assert lock_transaction is not None
    assert lock_transaction is read_transaction
    assert lock_active and read_active
