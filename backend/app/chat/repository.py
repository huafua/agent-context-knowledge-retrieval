import logging
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.chat.usage import token_count
from app.db.models import ChatCliSession, ChatMessage, ChatRun, ChatSession, ChatUsage
from app.runtime.contracts import RunResult

logger = logging.getLogger(__name__)


class ChatNotFound(LookupError):
    pass


class ChatOccupied(RuntimeError):
    pass


@dataclass(frozen=True)
class AcceptedRun:
    session_id: str
    run_id: str
    user_message_id: str
    assistant_message_id: str
    workspace_ref: str


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _iso(value: datetime) -> str:
    return value.isoformat() + "Z"


def _session_status(session: ChatSession) -> str:
    if session.blocked_reason is not None:
        return "blocked"
    if session.current_run_id is not None:
        return "running"
    return "idle"


def _safe_error(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, str) and value in {
        "cleanup_unconfirmed", "start_failed", "runtime_error", "stream_error", "stdin_error",
        "protocol_error", "process_failed", "adapter_error", "missing_result",
        "service_interrupted", "resume_unavailable", "session_mismatch", "resume_failed",
    }:
        return value
    return "runtime_error"


def normalized_usage(usage: dict) -> dict:
    source = usage.get("source")
    if source not in ("mock_test_data", "claude_result_unverified_semantics"):
        source = None
    cost = usage.get("cost_usd") if source == "claude_result_unverified_semantics" else None
    if (
        not isinstance(cost, (int, float)) or isinstance(cost, bool)
        or not math.isfinite(cost) or cost < 0 or cost >= 10**12
    ):
        cost = None
    return {
        "input_tokens": token_count(usage.get("input_tokens")),
        "output_tokens": token_count(usage.get("output_tokens")),
        "cache_read_tokens": token_count(usage.get("cache_read_tokens")),
        "cache_write_tokens": token_count(usage.get("cache_creation_tokens")),
        "source": source, "cost": cost,
        "currency": "USD" if cost is not None else None,
        "cost_source": "claude_cli_reported" if cost is not None else None,
    }


class ChatRepository:
    def __init__(
        self, engine: Engine, workspace_root: Path, owner_id: str, agent_id: str,
        *, max_message_bytes: int = 32 * 1024,
    ):
        if max_message_bytes < 1:
            raise ValueError("message limit must be positive")
        self.engine = engine
        self.workspace_root = workspace_root.resolve(strict=True)
        if not self.workspace_root.is_dir():
            raise ValueError("workspace root is not a directory")
        self.owner_id = owner_id
        self.agent_id = agent_id
        self.max_message_bytes = max_message_bytes

    def create_session(self) -> dict:
        session_id = str(uuid4())
        workspace_ref = str(uuid4())
        workspace = self.workspace_root / workspace_ref
        workspace.mkdir(mode=0o700)
        now = _utc_now()
        try:
            with Session(self.engine) as db, db.begin():
                db.add(ChatSession(
                    id=session_id,
                    owner_id=self.owner_id,
                    agent_id=self.agent_id,
                    title="新聊天",
                    workspace_ref=workspace_ref,
                    current_run_id=None,
                    blocked_reason=None,
                    created_at=now,
                    updated_at=now,
                ))
        except SQLAlchemyError:
            try:
                workspace.rmdir()
            except OSError as exc:
                logger.error("chat_workspace_cleanup_failed", extra={"error_type": type(exc).__name__})
            raise
        return {
            "session_id": session_id,
            "title": "新聊天",
            "status": "idle",
            "created_at": _iso(now),
        }

    def begin_run(self, session_id: str, content: str, configuration: dict) -> AcceptedRun:
        if not content.strip() or len(content.encode("utf-8")) > self.max_message_bytes:
            raise ValueError("message must be nonempty and within the configured byte limit")
        run_id = str(uuid4())
        user_id = str(uuid4())
        assistant_id = str(uuid4())
        now = _utc_now()
        with Session(self.engine) as db, db.begin():
            session = db.scalar(
                select(ChatSession)
                .where(ChatSession.id == session_id, ChatSession.owner_id == self.owner_id)
                .with_for_update()
            )
            if session is None:
                raise ChatNotFound("session does not exist")
            if session.current_run_id is not None or session.blocked_reason is not None:
                raise ChatOccupied("session is unavailable")
            session.current_run_id = run_id
            session.updated_at = now
            if session.title == "新聊天":
                session.title = content.strip()[:80]
            db.add(ChatRun(
                id=run_id,
                session_id=session_id,
                user_message_id=user_id,
                assistant_message_id=assistant_id,
                configuration=configuration,
                status="pending",
                created_at=now,
            ))
            db.flush()
            db.add_all([
                ChatMessage(
                    id=user_id, session_id=session_id, run_id=run_id, role="user",
                    content=content, truncated=False, created_at=now,
                ),
                ChatMessage(
                    id=assistant_id, session_id=session_id, run_id=run_id, role="assistant",
                    content="", status="pending", truncated=False,
                    created_at=now + timedelta(microseconds=1),
                ),
            ])
            workspace_ref = session.workspace_ref
        return AcceptedRun(session_id, run_id, user_id, assistant_id, workspace_ref)

    def list_sessions(self) -> list[dict]:
        with Session(self.engine) as db:
            sessions = db.scalars(
                select(ChatSession)
                .where(ChatSession.owner_id == self.owner_id)
                .order_by(ChatSession.created_at, ChatSession.id)
            ).all()
            return [{
                "session_id": session.id,
                "title": session.title,
                "status": _session_status(session),
                "error": session.blocked_reason,
                "updated_at": _iso(session.updated_at),
            } for session in sessions]

    def messages(self, session_id: str) -> dict:
        with Session(self.engine) as db:
            session = db.scalar(
                select(ChatSession).where(
                    ChatSession.id == session_id, ChatSession.owner_id == self.owner_id
                )
            )
            if session is None:
                raise ChatNotFound("session does not exist")
            rows = db.execute(
                select(ChatMessage, ChatUsage)
                .outerjoin(ChatUsage, ChatUsage.run_id == ChatMessage.run_id)
                .where(ChatMessage.session_id == session_id)
                .order_by(ChatMessage.created_at, ChatMessage.id)
            ).all()
            messages = []
            for message, usage in rows:
                data = None
                if message.role == "assistant" and usage is not None:
                    data = {
                        "input_tokens": usage.input_tokens,
                        "output_tokens": usage.output_tokens,
                        "cache_read_tokens": usage.cache_read_tokens,
                        "cache_write_tokens": usage.cache_write_tokens,
                        "source": usage.source,
                        "cost": float(usage.cost) if usage.cost is not None else None,
                        "currency": usage.currency,
                        "cost_source": usage.cost_source,
                    }
                messages.append({
                    "message_id": message.id,
                    "run_id": message.run_id,
                    "role": message.role,
                    "content": message.content,
                    "status": message.status,
                    "truncated": message.truncated,
                    "error": message.error,
                    "usage": data,
                    "created_at": _iso(message.created_at),
                })
            return {
                "session_id": session.id,
                "status": _session_status(session),
                "error": session.blocked_reason,
                "messages": messages,
            }

    def get_resume(self, session_id: str, cli_type: str, environment_id: str) -> str | None:
        with Session(self.engine) as db:
            session = db.scalar(
                select(ChatSession).where(
                    ChatSession.id == session_id, ChatSession.owner_id == self.owner_id
                )
            )
            if session is None:
                raise ChatNotFound("session does not exist")
            cli = db.get(ChatCliSession, session_id)
            if cli is None:
                return None
            if cli.cli_type != cli_type or cli.environment_id != environment_id:
                raise ChatOccupied("CLI session environment changed")
            if not cli.cli_session_id:
                raise ChatOccupied("CLI session cannot be resumed")
            return cli.cli_session_id

    def attach_runtime(self, run_id: str, runtime_id: str) -> None:
        with Session(self.engine) as db, db.begin():
            run = db.get(ChatRun, run_id)
            if run is None:
                raise ChatNotFound("run does not exist")
            run.runtime_run_id = runtime_id

    def mark_started(self, run_id: str, resource_id: str | None) -> None:
        with Session(self.engine) as db, db.begin():
            run = db.get(ChatRun, run_id)
            if run is None:
                raise ChatNotFound("run does not exist")
            run.status = "running"
            run.started_at = _utc_now()
            run.resource_id = resource_id
            message = db.get(ChatMessage, run.assistant_message_id)
            if message is None:
                raise ChatNotFound("assistant message does not exist")
            message.status = "running"

    def finish_run(
        self, accepted: AcceptedRun, result: RunResult, text: str, truncated: bool,
        cli_type: str, environment_id: str, model: str | None, *, resumed: bool = False,
    ) -> None:
        with Session(self.engine) as db, db.begin():
            session = db.scalar(
                select(ChatSession).where(ChatSession.id == accepted.session_id).with_for_update()
            )
            run = db.get(ChatRun, accepted.run_id)
            message = db.get(ChatMessage, accepted.assistant_message_id)
            if (
                session is None or session.owner_id != self.owner_id
                or run is None or message is None or session.current_run_id != accepted.run_id
            ):
                raise ChatNotFound("active run does not exist")
            run.status = result.status
            run.started_at = (
                result.started_at.astimezone(timezone.utc).replace(tzinfo=None)
                if result.started_at is not None else None
            )
            run.ended_at = result.ended_at.astimezone(timezone.utc).replace(tzinfo=None)
            run.error = _safe_error(result.error)
            if result.resource_id is not None:
                run.resource_id = result.resource_id
            message.content = text
            message.status = result.status
            message.truncated = truncated
            message.error = _safe_error(result.error)
            if result.started_at is not None:
                cli = db.get(ChatCliSession, session.id)
                if result.session_id is None:
                    session.blocked_reason = "resume_unavailable"
                elif cli is not None and (
                    cli.cli_type != cli_type or cli.environment_id != environment_id
                    or cli.cli_session_id != result.session_id
                ):
                    session.blocked_reason = "session_mismatch"
                elif cli is None:
                    db.add(ChatCliSession(
                        session_id=session.id, cli_type=cli_type,
                        cli_session_id=result.session_id, environment_id=environment_id,
                    ))
            if result.error == "cleanup_unconfirmed":
                session.blocked_reason = "cleanup_unconfirmed"
            elif result.error == "resume_unavailable":
                session.blocked_reason = "resume_unavailable"
            elif resumed and result.status == "failed" and session.blocked_reason is None:
                session.blocked_reason = "resume_failed"
            if result.usage is not None:
                usage = normalized_usage(result.usage)
                db.add(ChatUsage(
                    run_id=run.id, cli=cli_type, model=model,
                    **usage,
                    estimated=False if usage["cost"] is not None else None,
                ))
            session.current_run_id = None
            session.updated_at = _utc_now()

    def cleanup_reference(self, session_id: str) -> tuple[str, str]:
        with Session(self.engine) as db:
            session = db.scalar(
                select(ChatSession).where(
                    ChatSession.id == session_id, ChatSession.owner_id == self.owner_id
                )
            )
            if session is None:
                raise ChatNotFound("session does not exist")
            if session.current_run_id is not None or session.blocked_reason != "cleanup_unconfirmed":
                raise ChatOccupied("session does not have retryable cleanup")
            run = db.scalar(
                select(ChatRun)
                .where(ChatRun.session_id == session_id)
                .order_by(ChatRun.created_at.desc(), ChatRun.id.desc())
                .limit(1)
            )
            if run is None or run.error != "cleanup_unconfirmed" or run.runtime_run_id is None:
                raise ChatOccupied("cleanup reference is unavailable")
            return run.id, run.runtime_run_id

    def confirm_cleanup(self, session_id: str, run_id: str) -> str:
        with Session(self.engine) as db, db.begin():
            session = db.scalar(
                select(ChatSession)
                .where(ChatSession.id == session_id, ChatSession.owner_id == self.owner_id)
                .with_for_update()
            )
            run = db.get(ChatRun, run_id)
            if session is None:
                raise ChatNotFound("session does not exist")
            if (
                session.current_run_id is not None or session.blocked_reason != "cleanup_unconfirmed"
                or run is None or run.session_id != session_id or run.error != "cleanup_unconfirmed"
            ):
                raise ChatOccupied("cleanup state changed")
            cli = db.get(ChatCliSession, session.id)
            session.blocked_reason = None if cli and cli.cli_session_id else "resume_unavailable"
            session.updated_at = _utc_now()
            return _session_status(session)

    def recover_interrupted(self) -> int:
        with Session(self.engine) as db, db.begin():
            sessions = db.scalars(
                select(ChatSession)
                .where(ChatSession.current_run_id.is_not(None))
                .with_for_update()
            ).all()
            for session in sessions:
                run = db.get(ChatRun, session.current_run_id)
                if run is not None and run.status in {"pending", "running"}:
                    run.status = "failed"
                    run.error = "service_interrupted"
                    run.ended_at = _utc_now()
                    message = db.get(ChatMessage, run.assistant_message_id)
                    if message is not None:
                        message.status = "failed"
                        message.error = "service_interrupted"
                session.current_run_id = None
                session.blocked_reason = "service_interrupted"
                session.updated_at = _utc_now()
            return len(sessions)
