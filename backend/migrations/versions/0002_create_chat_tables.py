"""Create Chat sessions, runs, messages and usage.

Revision ID: 0002_chat
Revises: 0001_system_metadata
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects.mysql import DATETIME, LONGTEXT

revision: str = "0002_chat"
down_revision: Union[str, None] = "0001_system_metadata"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    chat_time = sa.DateTime().with_variant(DATETIME(fsp=6), "mysql")
    op.create_table(
        "chat_sessions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("owner_id", sa.String(128), nullable=False),
        sa.Column("agent_id", sa.String(128), nullable=False),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("workspace_ref", sa.String(36), nullable=False, unique=True),
        sa.Column("current_run_id", sa.String(36)),
        sa.Column("blocked_reason", sa.String(64)),
        sa.Column("created_at", chat_time, nullable=False),
        sa.Column("updated_at", chat_time, nullable=False),
    )
    op.create_index(
        "ix_chat_sessions_owner_created", "chat_sessions", ["owner_id", "created_at", "id"]
    )
    op.create_table(
        "chat_cli_sessions",
        sa.Column("session_id", sa.String(36), sa.ForeignKey("chat_sessions.id"), primary_key=True),
        sa.Column("cli_type", sa.String(32), nullable=False),
        sa.Column("cli_session_id", sa.String(128)),
        sa.Column("environment_id", sa.String(255), nullable=False),
    )
    op.create_table(
        "chat_runs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("chat_sessions.id"), nullable=False),
        sa.Column("user_message_id", sa.String(36), nullable=False),
        sa.Column("assistant_message_id", sa.String(36), nullable=False),
        sa.Column("configuration", sa.JSON(), nullable=False),
        sa.Column("runtime_run_id", sa.String(36)),
        sa.Column("resource_id", sa.String(255)),
        sa.Column("status", sa.String(32), nullable=False),
        sa.Column("created_at", chat_time, nullable=False),
        sa.Column("started_at", chat_time),
        sa.Column("ended_at", chat_time),
        sa.Column("error", sa.String(64)),
        sa.UniqueConstraint("id", "session_id", name="uq_chat_runs_id_session"),
    )
    op.create_index(
        "ix_chat_runs_session_created", "chat_runs", ["session_id", "created_at", "id"]
    )
    op.create_table(
        "chat_messages",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("chat_sessions.id"), nullable=False),
        sa.Column("run_id", sa.String(36), nullable=False),
        sa.Column("role", sa.String(16), nullable=False),
        sa.Column("content", sa.Text().with_variant(LONGTEXT(), "mysql"), nullable=False),
        sa.Column("status", sa.String(32)),
        sa.Column("truncated", sa.Boolean(), nullable=False),
        sa.Column("error", sa.String(64)),
        sa.Column("created_at", chat_time, nullable=False),
        sa.ForeignKeyConstraint(
            ["run_id", "session_id"], ["chat_runs.id", "chat_runs.session_id"],
            name="fk_chat_messages_run_session",
        ),
    )
    op.create_index(
        "ix_chat_messages_session_created", "chat_messages", ["session_id", "created_at", "id"]
    )
    op.create_table(
        "chat_usage",
        sa.Column("run_id", sa.String(36), sa.ForeignKey("chat_runs.id"), primary_key=True),
        sa.Column("cli", sa.String(32), nullable=False),
        sa.Column("model", sa.String(128)),
        sa.Column("input_tokens", sa.Integer()),
        sa.Column("output_tokens", sa.Integer()),
        sa.Column("cache_read_tokens", sa.Integer()),
        sa.Column("cache_write_tokens", sa.Integer()),
        sa.Column("source", sa.String(128)),
        sa.Column("cost", sa.Numeric(20, 8)),
        sa.Column("currency", sa.String(8)),
        sa.Column("cost_source", sa.String(128)),
        sa.Column("price_source", sa.String(255)),
        sa.Column("price_version", sa.String(128)),
        sa.Column("estimated", sa.Boolean()),
    )


def downgrade() -> None:
    op.drop_table("chat_usage")
    op.drop_index("ix_chat_messages_session_created", table_name="chat_messages")
    op.drop_table("chat_messages")
    op.drop_index("ix_chat_runs_session_created", table_name="chat_runs")
    op.drop_table("chat_runs")
    op.drop_table("chat_cli_sessions")
    op.drop_index("ix_chat_sessions_owner_created", table_name="chat_sessions")
    op.drop_table("chat_sessions")
