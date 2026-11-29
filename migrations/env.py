from alembic import context
from sqlalchemy import create_engine

from app.config import get_settings
from app.models import Base


def run_migrations():
    url = get_settings().database_url
    if context.is_offline_mode():
        context.configure(url=url, target_metadata=Base.metadata, literal_binds=True)
        sqlite = context.get_context().dialect.name == "sqlite"
        if sqlite:
            context.execute("PRAGMA foreign_keys=OFF")
            context.execute("BEGIN IMMEDIATE")
        with context.begin_transaction():
            context.run_migrations()
        if sqlite:
            context.execute("COMMIT")
            context.execute("PRAGMA foreign_keys=ON")
    else:
        engine = create_engine(url)
        with engine.connect() as connection:
            if connection.dialect.name == "sqlite":
                # Batch table rebuilds need foreign keys off and an atomic write transaction.
                connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
                connection.exec_driver_sql("BEGIN IMMEDIATE")
            context.configure(connection=connection, target_metadata=Base.metadata)
            with context.begin_transaction():
                context.run_migrations()
            if connection.in_transaction():
                connection.commit()
        engine.dispose()


run_migrations()
