import asyncio
import hashlib
import json
import logging
import os
from collections import deque
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy.exc import SQLAlchemyError

from app.chat.repository import (
    AcceptedRun, ChatNotFound, ChatOccupied, ChatRepository, _safe_error, normalized_usage,
)
from app.chat.usage import UsageAccumulator
from app.core.settings import Settings
from app.runtime.contracts import RunRequest, RunResult
from app.runtime.manager import RunHandle, RuntimeManager

logger = logging.getLogger(__name__)


class EventChannel:
    def __init__(self, session_id: str, run_id: str, event_limit: int, byte_limit: int):
        self.session_id = session_id
        self.run_id = run_id
        self.event_limit = event_limit
        self.byte_limit = byte_limit
        self.events: deque[bytes] = deque()
        self.size = 0
        self.sequence = 0
        self.closed = False
        self.wake = asyncio.Event()

    def emit(self, kind: str, data: dict) -> None:
        if self.closed:
            return
        event = {
            "type": kind, "session_id": self.session_id, "run_id": self.run_id,
            "sequence": self.sequence + 1, "data": data,
        }
        payload = json.dumps(event, ensure_ascii=False, separators=(",", ":"))
        encoded = f"event: {kind}\ndata: {payload}\n\n".encode("utf-8")
        if len(self.events) >= self.event_limit or self.size + len(encoded) > self.byte_limit:
            self.events.clear()
            self.size = 0
            self.close()
            return
        self.sequence += 1
        self.events.append(encoded)
        self.size += len(encoded)
        self.wake.set()

    def close(self) -> None:
        self.closed = True
        self.wake.set()

    async def stream(self):
        try:
            while True:
                if self.events:
                    encoded = self.events.popleft()
                    self.size -= len(encoded)
                    yield encoded
                elif self.closed:
                    return
                else:
                    self.wake.clear()
                    await self.wake.wait()
        finally:
            self.close()
            self.events.clear()
            self.size = 0


@dataclass
class ActiveRun:
    accepted: AcceptedRun
    channel: EventChannel
    handle: RunHandle | None = None
    cancel_requested: bool = False
    task: asyncio.Task | None = None
    result: RunResult | None = None


@dataclass
class Reply:
    limit: int
    data: bytearray = field(default_factory=bytearray)
    truncated: bool = False

    def append(self, text: str) -> str:
        if self.truncated:
            return ""
        encoded = text.encode("utf-8")
        remaining = self.limit - len(self.data)
        clipped = encoded[:remaining].decode("utf-8", errors="ignore")
        self.data.extend(clipped.encode("utf-8"))
        if len(encoded) > remaining:
            self.truncated = True
        return clipped

    def replace(self, text: str) -> None:
        self.data.clear()
        self.truncated = False
        self.append(text)

    @property
    def text(self) -> str:
        return self.data.decode("utf-8")


class ChatService:
    def __init__(self, repository: ChatRepository, manager: RuntimeManager, settings: Settings):
        self.repository = repository
        self.manager = manager
        self.settings = settings
        self.active: dict[str, ActiveRun] = {}
        self.save_failed: set[str] = set()
        self.tasks: set[asyncio.Task] = set()
        self.cleanup_lock = asyncio.Lock()
        identity = json.dumps({
            "adapter": settings.chat_adapter,
            "environment": settings.chat_environment,
            "workspace_root": str(manager.root),
            "claude_executable": settings.runtime_claude_executable,
            "home": os.environ.get("HOME") if settings.chat_adapter == "claude" else None,
        }, sort_keys=True).encode("utf-8")
        self.environment_id = hashlib.sha256(identity).hexdigest()

    async def send(self, session_id: str, content: str, request_id: str) -> EventChannel:
        if session_id in self.save_failed:
            raise ChatOccupied("session has unsaved results")
        config = {
            "adapter": self.settings.chat_adapter,
            "environment": self.settings.chat_environment,
            "model": self.settings.chat_model_id,
            "environment_id": self.environment_id,
        }
        accepted = await asyncio.to_thread(self.repository.begin_run, session_id, content, config)
        channel = EventChannel(
            session_id, accepted.run_id, self.settings.chat_queue_events, self.settings.chat_queue_bytes
        )
        state = ActiveRun(accepted, channel)
        channel.emit("accepted", {
            "user_message_id": accepted.user_message_id,
            "assistant_message_id": accepted.assistant_message_id,
        })
        self.active[session_id] = state
        coroutine = self._run(state, content, request_id)
        try:
            task = asyncio.create_task(coroutine)
        except RuntimeError as exc:
            coroutine.close()
            logger.error("chat_task_registration_failed", extra={
                "run_id": accepted.run_id, "error_type": type(exc).__name__
            })
            channel.emit("error", {"code": "start_failed", "message": "無法啟動後台執行。"})
            result = RunResult(
                "", "failed", None, datetime.now(timezone.utc), None,
                error="start_failed", exit_code_reason="process_not_started",
            )
            await self._finalize(state, result, Reply(self.settings.chat_reply_limit), resumed=False)
            return channel
        state.task = task
        self.tasks.add(task)
        task.add_done_callback(lambda completed: self._task_done(state, completed))
        return channel

    def _task_done(self, state: ActiveRun, task: asyncio.Task) -> None:
        self.tasks.discard(task)
        error = asyncio.CancelledError() if task.cancelled() else task.exception()
        if error is None:
            return
        logger.error("chat_task_failed", extra={
            "run_id": state.accepted.run_id, "error_type": type(error).__name__
        })
        if state.handle is not None:
            try:
                state.handle.cancel()
            except LookupError:
                logger.error("chat_task_handle_unavailable", extra={"run_id": state.accepted.run_id})
        self.save_failed.add(state.accepted.session_id)
        state.channel.emit("error", {"code": "save_failed", "message": "保存狀態未確認，暫時無法繼續聊天。"})
        state.channel.emit("finished", {
            "status": state.result.status if state.result else "failed",
            "saved": False, "truncated": False,
        })
        state.channel.close()
        if self.active.get(state.accepted.session_id) is state:
            self.active.pop(state.accepted.session_id)

    def stop(self, session_id: str) -> dict:
        state = self.active.get(session_id)
        if state is None or (state.handle is not None and state.handle.result_nowait() is not None):
            return {"session_id": session_id, "run_id": None, "accepted": False, "status": "idle"}
        already_requested = state.cancel_requested
        state.cancel_requested = True
        if state.handle is not None:
            state.handle.cancel()
        return {
            "session_id": session_id, "run_id": state.accepted.run_id,
            "accepted": not already_requested, "status": "stopping",
        }

    async def retry_cleanup(self, session_id: str) -> dict:
        async with self.cleanup_lock:
            if session_id in self.active or session_id in self.save_failed:
                raise ChatOccupied("session still has an active or unsaved run")
            run_id, runtime_id = await asyncio.to_thread(self.repository.cleanup_reference, session_id)
            try:
                confirmed = await self.manager.retry_cleanup(runtime_id)
            except (LookupError, RuntimeError) as exc:
                raise ChatOccupied("runtime cleanup handle is unavailable") from exc
            if not confirmed:
                return {"session_id": session_id, "confirmed": False, "status": "blocked"}
            status = await asyncio.to_thread(self.repository.confirm_cleanup, session_id, run_id)
            return {"session_id": session_id, "confirmed": True, "status": status}

    async def _run(self, state: ActiveRun, content: str, request_id: str) -> None:
        accepted = state.accepted
        reply = Reply(self.settings.chat_reply_limit)
        usage = UsageAccumulator("unknown")
        display_truncated = False
        resumed = False
        try:
            resume = await asyncio.to_thread(
                self.repository.get_resume, accepted.session_id,
                self.settings.chat_adapter, self.environment_id,
            )
            resumed = resume is not None
            if resume and self.settings.chat_environment != "local":
                raise ChatOccupied("CLI session cannot be resumed in this environment")
            if state.cancel_requested:
                result = RunResult(
                    "", "cancelled", None, datetime.now(timezone.utc), None,
                    exit_code_reason="process_not_started",
                )
            else:
                handle = self.manager.submit(RunRequest(
                    goal=content,
                    workspace=Path(self.manager.root) / accepted.workspace_ref,
                    adapter=self.settings.chat_adapter,
                    environment=self.settings.chat_environment,
                    session_id=resume,
                    model_id=self.settings.chat_model_id,
                    request_id=request_id,
                ))
                state.handle = handle
                if state.cancel_requested:
                    handle.cancel()
                await asyncio.to_thread(self.repository.attach_runtime, accepted.run_id, handle.run_id)
                async for event in handle.events():
                    if event.type == "started":
                        await asyncio.to_thread(
                            self.repository.mark_started, accepted.run_id, handle.resource_id
                        )
                        state.channel.emit("started", {})
                    elif event.type == "output" and event.data.get("stream") == "runtime":
                        if not display_truncated:
                            display_truncated = True
                            state.channel.emit("output", {"text": "", "truncated": True})
                    elif event.type == "output" and event.data.get("stream") == "stdout":
                        text = event.data.get("text")
                        if isinstance(text, str):
                            before = reply.truncated
                            clipped = reply.append(text)
                            if event.data.get("truncated") is True:
                                display_truncated = True
                            if clipped or (reply.truncated and not before):
                                state.channel.emit("output", {
                                    "text": clipped,
                                    "truncated": reply.truncated or display_truncated,
                                })
                    elif event.type == "error":
                        code = _safe_error(event.data.get("category")) or "runtime_error"
                        state.channel.emit("error", {"code": code, "message": "執行未能完成。"})
                    elif event.type == "usage":
                        usage.observe(event.data)
                result = await handle.wait()
        except ChatOccupied:
            result = RunResult(
                "", "failed", None, datetime.now(timezone.utc), None,
                error="resume_unavailable", exit_code_reason="process_not_started",
            )
            state.channel.emit("error", {"code": "resume_unavailable", "message": "無法恢復會話，請新建聊天。"})
        except Exception as exc:
            logger.error("chat_run_failed", extra={"run_id": accepted.run_id, "error_type": type(exc).__name__})
            state.channel.emit("error", {"code": "runtime_error", "message": "執行未能完成。"})
            if state.handle is not None:
                state.handle.cancel()
                try:
                    result = await state.handle.wait()
                except Exception as wait_exc:
                    logger.error("chat_wait_failed", extra={
                        "run_id": accepted.run_id, "error_type": type(wait_exc).__name__
                    })
                    result = RunResult(
                        state.handle.run_id, "failed", None, datetime.now(timezone.utc), None,
                        error="cleanup_unconfirmed", exit_code_reason="exit_unconfirmed",
                    )
            else:
                result = RunResult(
                    "", "failed", None, datetime.now(timezone.utc), None,
                    error="start_failed", exit_code_reason="process_not_started",
                )

        if result.status == "succeeded" and result.text is not None:
            reply.replace(result.text)
        elif display_truncated:
            reply.truncated = True
        result = replace(result, usage=usage.result(result.usage))
        await self._finalize(state, result, reply, resumed=resumed)

    async def _finalize(
        self, state: ActiveRun, result: RunResult, reply: Reply, *, resumed: bool,
    ) -> None:
        state.result = result
        accepted = state.accepted
        args = (
            accepted, result, reply.text, reply.truncated, self.settings.chat_adapter,
            self.environment_id, self.settings.chat_model_id,
        )
        try:
            await asyncio.to_thread(self.repository.finish_run, *args, resumed=resumed)
        except (SQLAlchemyError, ChatNotFound) as exc:
            logger.error("chat_save_failed", extra={
                "run_id": accepted.run_id, "error_type": type(exc).__name__
            })
            self.save_failed.add(accepted.session_id)
            state.channel.emit("error", {"code": "save_failed", "message": "保存失敗，暫時無法繼續聊天。"})
            state.channel.emit("finished", {
                "status": result.status, "saved": False, "truncated": reply.truncated,
            })
            state.channel.close()
            for attempt in range(3):
                await asyncio.sleep(0.1 * (attempt + 1))
                try:
                    await asyncio.to_thread(self.repository.finish_run, *args, resumed=resumed)
                except (SQLAlchemyError, ChatNotFound) as retry_exc:
                    logger.error("chat_save_retry_failed", extra={
                        "run_id": accepted.run_id, "error_type": type(retry_exc).__name__
                    })
                else:
                    self.save_failed.discard(accepted.session_id)
                    break
        else:
            if result.usage is not None:
                state.channel.emit("usage", normalized_usage(result.usage))
            state.channel.emit("finished", {
                "status": result.status, "saved": True, "truncated": reply.truncated,
            })
            state.channel.close()
        finally:
            if self.active.get(accepted.session_id) is state:
                self.active.pop(accepted.session_id)

    async def close(self) -> None:
        for state in list(self.active.values()):
            state.cancel_requested = True
            if state.handle is not None:
                state.handle.cancel()
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)
