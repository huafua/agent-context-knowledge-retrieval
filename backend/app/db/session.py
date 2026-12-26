from sqlalchemy import create_engine
from sqlalchemy.engine import Engine

from app.core.settings import settings

engine = create_engine(
    settings.database_url,
    connect_args=settings.database_connect_args,
    pool_pre_ping=True,
)


def get_engine() -> Engine:
    return engine
