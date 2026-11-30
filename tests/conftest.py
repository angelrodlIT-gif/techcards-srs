import os

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.db import get_database_dialect, get_db
from app.main import app, get_clock
from app.models import Base


@pytest.fixture
def db_engine(request, tmp_path):
    url = os.getenv("TEST_DATABASE_URL", "sqlite://")
    if getattr(request, "param", None) == "file":
        url = f"sqlite:///{tmp_path / 'interviews.db'}"
    options = {"connect_args": {"check_same_thread": False}, "poolclass": StaticPool}
    engine = create_engine(url, **(options if url in {"sqlite://", "sqlite:///:memory:"} else {}))
    if url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def enable_foreign_keys(connection, _):
            connection.execute("PRAGMA foreign_keys=ON")

    # TEST_DATABASE_URL must point at a disposable database, never production.
    Base.metadata.create_all(engine)
    try:
        yield engine
    finally:
        Base.metadata.drop_all(engine)
        engine.dispose()


@pytest.fixture
def client(db_engine):
    def override_db():
        with Session(db_engine) as session:
            yield session

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_database_dialect] = lambda: db_engine.dialect.name
    try:
        with TestClient(app, client=("127.0.0.1", 50000)) as test_client:
            yield test_client
    finally:
        app.dependency_overrides.clear()


@pytest.fixture
def set_clock(client):
    current = {"now": None}

    def _set(value):
        current["now"] = value
        app.dependency_overrides[get_clock] = lambda: lambda: current["now"]

    return _set


@pytest.fixture
def private_postgres_logging(db_engine):
    if db_engine.dialect.name != "postgresql":
        yield
        return

    def configure(connection, *_):
        with connection.cursor() as cursor:
            cursor.execute("SET log_error_verbosity = terse")
            cursor.execute("SET log_min_error_statement = panic")
            cursor.execute("SET log_parameter_max_length_on_error = 0")
            cursor.execute("SET log_parameter_max_length = 0")
            cursor.execute("SET log_statement = none")
        connection.commit()

    event.listen(db_engine, "checkout", configure)
    try:
        yield
    finally:
        event.remove(db_engine, "checkout", configure)
