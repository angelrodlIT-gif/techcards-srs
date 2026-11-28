from functools import lru_cache
from ipaddress import ip_address
from os import environ

from sqlalchemy import Engine, create_engine
from sqlalchemy.orm import Session

from app.config import get_settings


@lru_cache
def get_engine():
    return build_engine(get_settings().database_url)


def build_engine(url: str, **options) -> Engine:
    return create_engine(url, pool_pre_ping=True, hide_parameters=True, **options)


def uses_local_postgres(session: Session) -> bool:
    engine = session.get_bind()
    if engine.dialect.name != "postgresql" or engine.dialect.driver != "psycopg":
        return False

    args, params = engine.dialect.create_connect_args(engine.url)
    overrides = {"hostaddr", "service", "passfile"}
    if (
        args
        or overrides.intersection(params)
        or any(f"PG{k.upper()}" in environ for k in overrides)
    ):
        return False

    host = params.get("host")
    socket_paths = {"/var/run/postgresql", "/run/postgresql"}
    compose_db = host == "db" and get_settings().interview_compose_db
    if not isinstance(host, str) or (
        host not in {"localhost", "127.0.0.1", "::1", *socket_paths} and not compose_db
    ):
        return False

    # Inspect the libpq connection as well as its configured arguments.
    info = session.connection().connection.driver_connection.info
    if info.host != host:
        return False
    if host in socket_paths:
        return not info.hostaddr
    try:
        peer = ip_address(info.hostaddr)
    except ValueError:
        return False
    return peer.is_private if compose_db else peer.is_loopback


def get_db():
    with Session(get_engine()) as session:
        yield session
