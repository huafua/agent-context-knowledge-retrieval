from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    JSON, Boolean, DateTime, ForeignKey, ForeignKeyConstraint, Index, Integer, Numeric,
    String, Text, UniqueConstraint, func,
)
from sqlalchemy.dialects.mysql import DATETIME, LONGTEXT
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class SystemMetadata(Base):
    __tablename__ = "system_metadata"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    key: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime,
        nullable=False,
        server_default=func.current_timestamp(),
    )


chat_text = Text().with_variant(LONGTEXT(), "mysql")
chat_time = DateTime().with_variant(DATETIME(fsp=6), "mysql")


class ChatSession(Base):
    __tablename__ = "chat_sessions"
    __table_args__ = (Index("ix_chat_sessions_owner_created", "owner_id", "created_at", "id"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    owner_id: Mapped[str] = mapped_column(String(128), nullable=False)
    agent_id: Mapped[str] = mapped_column(String(128), nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    workspace_ref: Mapped[str] = mapped_column(String(36), unique=True, nullable=False)
    current_run_id: Mapped[str | None] = mapped_column(String(36))
    blocked_reason: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(chat_time, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(chat_time, nullable=False)


class ChatCliSession(Base):
    __tablename__ = "chat_cli_sessions"

    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("chat_sessions.id"), primary_key=True
    )
    cli_type: Mapped[str] = mapped_column(String(32), nullable=False)
    cli_session_id: Mapped[str | None] = mapped_column(String(128))
    environment_id: Mapped[str] = mapped_column(String(255), nullable=False)


class ChatRun(Base):
    __tablename__ = "chat_runs"
    __table_args__ = (
        UniqueConstraint("id", "session_id", name="uq_chat_runs_id_session"),
        Index("ix_chat_runs_session_created", "session_id", "created_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("chat_sessions.id"), nullable=False
    )
    user_message_id: Mapped[str] = mapped_column(String(36), nullable=False)
    assistant_message_id: Mapped[str] = mapped_column(String(36), nullable=False)
    configuration: Mapped[dict[str, Any]] = mapped_column(JSON, nullable=False)
    runtime_run_id: Mapped[str | None] = mapped_column(String(36))
    resource_id: Mapped[str | None] = mapped_column(String(255))
    status: Mapped[str] = mapped_column(String(32), nullable=False)
    created_at: Mapped[datetime] = mapped_column(chat_time, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(chat_time)
    ended_at: Mapped[datetime | None] = mapped_column(chat_time)
    error: Mapped[str | None] = mapped_column(String(64))


class ChatMessage(Base):
    __tablename__ = "chat_messages"
    __table_args__ = (
        ForeignKeyConstraint(
            ["run_id", "session_id"], ["chat_runs.id", "chat_runs.session_id"],
            name="fk_chat_messages_run_session",
        ),
        Index("ix_chat_messages_session_created", "session_id", "created_at", "id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("chat_sessions.id"), nullable=False
    )
    run_id: Mapped[str] = mapped_column(String(36), nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(chat_text, nullable=False)
    status: Mapped[str | None] = mapped_column(String(32))
    truncated: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    error: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(chat_time, nullable=False)


class ChatUsage(Base):
    __tablename__ = "chat_usage"

    run_id: Mapped[str] = mapped_column(String(36), ForeignKey("chat_runs.id"), primary_key=True)
    cli: Mapped[str] = mapped_column(String(32), nullable=False)
    model: Mapped[str | None] = mapped_column(String(128))
    input_tokens: Mapped[int | None] = mapped_column(Integer)
    output_tokens: Mapped[int | None] = mapped_column(Integer)
    cache_read_tokens: Mapped[int | None] = mapped_column(Integer)
    cache_write_tokens: Mapped[int | None] = mapped_column(Integer)
    source: Mapped[str | None] = mapped_column(String(128))
    cost: Mapped[Decimal | None] = mapped_column(Numeric(20, 8))
    currency: Mapped[str | None] = mapped_column(String(8))
    cost_source: Mapped[str | None] = mapped_column(String(128))
    price_source: Mapped[str | None] = mapped_column(String(255))
    price_version: Mapped[str | None] = mapped_column(String(128))
    estimated: Mapped[bool | None] = mapped_column(Boolean)
