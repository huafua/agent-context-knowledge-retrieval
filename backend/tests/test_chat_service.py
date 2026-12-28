import asyncio
import json
import threading
from datetime import datetime, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.pool import StaticPool

from app.chat.repository import ChatOccupied, ChatRepository
from app.chat.service import ChatService, EventChannel
from app.core.settings import Settings
from app.db.base import Base
from app.runtime.contracts import RunEvent, RunResult


class FinishedHandle:
    def __init__(self):
        self.run_id = "runtime-private"
        self.resource_id = "private-resource"
        self.cancelled = False

    def cancel(self):
        self.cancelled = True

    def result_nowait(self):
        return None

    async def events(self):
        now = datetime.now(timezone.utc)
        yield RunEvent(self.run_id, 1, "started", now, {})
        yield RunEvent(self.run_id, 2, "output", now, {"stream": "stdout", "text": "你"})
        yield RunEvent(self.run_id, 3, "output", now, {"stream": "stderr", "text": "private-secret"})
        yield RunEvent(self.run_id, 4, "output", now, {"stream": "stdout", "text": "好"})
        yield RunEvent(self.run_id, 5, "finished", now, {})

    async def wait(self):
        now = datetime.now(timezone.utc)
        return RunResult(
            self.run_id, "succeeded", now, now, 0,
            text="你好", session_id="mock-session-test",
            usage={"source": "mock_test_data", "input_tokens": 7, "output_tokens": 3},
        )


class Manager:
    def __init__(self, root):
        self.root = root
        self.requests = []

    def submit(self, request):
        self.requests.append(request)
        return FinishedHandle()


def build_service(tmp_path):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    repository = ChatRepository(engine, tmp_path, "user", "agent")
    settings = Settings(_env_file=None)
    manager = Manager(tmp_path)
    return ChatService(repository, manager, settings), repository, manager


async def collect(channel):
    return [chunk async for chunk in channel.stream()]


def test_background_run_persists_result_without_disclosing_stderr(tmp_path):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        events = [json.loads(chunk.decode().split("data: ", 1)[1]) for chunk in chunks]
        assert [event["type"] for event in events] == [
            "accepted", "started", "output", "output", "usage", "finished",
        ]
        assert events[-1]["data"]["saved"] is True
        assert "private-secret" not in repr(events)
        assert "runtime-private" not in repr(events)
        assert repository.messages(session_id)["messages"][-1]["content"] == "你好"
        assert len(manager.requests) == 1
        await service.close()

    asyncio.run(scenario())


def test_disconnect_does_not_cancel_or_prevent_saving(tmp_path):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        channel = await service.send(session_id, "hello", "request")
        stream = channel.stream()
        assert b"accepted" in await anext(stream)
        await stream.aclose()
        await asyncio.gather(*service.tasks)
        assert repository.messages(session_id)["messages"][-1]["content"] == "你好"
        assert len(manager.requests) == 1
        await service.close()

    asyncio.run(scenario())


def test_second_turn_resumes_actual_cli_session_in_same_workspace(tmp_path):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        await collect(await service.send(session_id, "first", "request"))
        await collect(await service.send(session_id, "second", "request"))
        assert manager.requests[0].session_id is None
        assert manager.requests[1].session_id == "mock-session-test"
        assert manager.requests[1].workspace == manager.requests[0].workspace
        await service.close()

    asyncio.run(scenario())


def test_start_failure_allows_retry_without_claiming_cli_started(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        original = manager.submit

        def fail_submit(request):
            raise RuntimeError("unavailable")

        monkeypatch.setattr(manager, "submit", fail_submit)
        chunks = b"".join(await collect(await service.send(session_id, "first", "request")))
        assert b"event: started" not in chunks
        assert b'"status":"failed"' in chunks
        assert repository.messages(session_id)["status"] == "idle"
        monkeypatch.setattr(manager, "submit", original)
        await collect(await service.send(session_id, "second", "request"))
        assert manager.requests[0].session_id is None
        await service.close()

    asyncio.run(scenario())


def test_failed_resume_blocks_and_does_not_start_new_cli_session(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        await collect(await service.send(session_id, "first", "request"))

        class FailedHandle(FinishedHandle):
            async def wait(self):
                result = await super().wait()
                return RunResult(
                    result.run_id, "failed", result.started_at, result.ended_at, 1,
                    session_id=result.session_id, error="process_failed",
                )

        def fail_resume(request):
            manager.requests.append(request)
            return FailedHandle()

        monkeypatch.setattr(manager, "submit", fail_resume)
        await collect(await service.send(session_id, "second", "request"))
        assert manager.requests[-1].session_id == "mock-session-test"
        history = repository.messages(session_id)
        assert history["status"] == "blocked"
        assert history["error"] == "resume_failed"
        with pytest.raises(ChatOccupied):
            await service.send(session_id, "third", "request")
        assert len(manager.requests) == 2
        await service.close()

    asyncio.run(scenario())


def test_stop_before_handle_publication_prevents_runtime_submission(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        entered = threading.Event()
        release = threading.Event()
        original = repository.get_resume

        def delayed(*args):
            entered.set()
            assert release.wait(5)
            return original(*args)

        monkeypatch.setattr(repository, "get_resume", delayed)
        channel = await service.send(session_id, "hello", "request")
        assert await asyncio.to_thread(entered.wait, 5)
        assert service.stop(session_id)["accepted"]
        release.set()
        chunks = await collect(channel)
        assert b'"status":"cancelled"' in b"".join(chunks)
        assert not manager.requests
        await service.close()

    asyncio.run(scenario())


def test_initial_save_failure_never_submits_runtime(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        def fail_begin(*args):
            raise OperationalError("insert", {}, RuntimeError("unavailable"))

        monkeypatch.setattr(repository, "begin_run", fail_begin)
        with pytest.raises(OperationalError):
            await service.send(session_id, "hello", "request")
        assert not manager.requests
        assert repository.messages(session_id)["messages"] == []
        await service.close()

    asyncio.run(scenario())


@pytest.mark.parametrize(("status", "error", "session_status"), [
    ("failed", "cleanup_unconfirmed", "blocked"),
    ("timed_out", None, "idle"),
    ("cancelled", None, "idle"),
])
def test_non_success_retains_partial_text_and_cleanup_boundary(
    tmp_path, monkeypatch, status, error, session_status,
):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        class IncompleteHandle(FinishedHandle):
            async def wait(self):
                result = await super().wait()
                return RunResult(
                    result.run_id, status, result.started_at, result.ended_at, result.exit_code,
                    text="not a confirmed final answer", session_id=result.session_id, error=error,
                )

        monkeypatch.setattr(manager, "submit", lambda request: IncompleteHandle())
        chunks = await collect(await service.send(session_id, "hello", "request"))
        history = repository.messages(session_id)
        assert history["status"] == session_status
        assert history["messages"][-1]["content"] == "你好"
        assert history["messages"][-1]["status"] == status
        assert f'"status":"{status}"'.encode() in b"".join(chunks)
        if error:
            assert history["error"] == error
        await service.close()

    asyncio.run(scenario())


def test_final_save_failure_reports_unsaved_then_retries_without_second_run(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        original = repository.finish_run
        calls = 0

        def fail_then_save(*args, **kwargs):
            nonlocal calls
            calls += 1
            if calls <= 3:
                raise OperationalError("update", {}, RuntimeError("unavailable"))
            return original(*args, **kwargs)

        monkeypatch.setattr(repository, "finish_run", fail_then_save)
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        assert b'"code":"save_failed"' in b"".join(chunks)
        assert b'"saved":false' in b"".join(chunks)
        await asyncio.gather(*service.tasks)
        assert calls == 4
        assert len(manager.requests) == 1
        assert repository.messages(session_id)["messages"][-1]["content"] == "你好"
        await service.close()

    asyncio.run(scenario())


def test_persistent_save_failure_blocks_followup_without_rerunning(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]
        calls = 0

        def fail_save(*args, **kwargs):
            nonlocal calls
            calls += 1
            raise OperationalError("update", {}, RuntimeError("unavailable"))

        monkeypatch.setattr(repository, "finish_run", fail_save)
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        assert b'"saved":false' in b"".join(chunks)
        await asyncio.gather(*service.tasks)
        assert calls == 4
        assert session_id in service.save_failed
        with pytest.raises(ChatOccupied):
            await service.send(session_id, "again", "request")
        assert len(manager.requests) == 1
        await service.close()

    asyncio.run(scenario())


def test_unexpected_background_failure_is_reported_and_blocks_followup(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        def unexpected(*args, **kwargs):
            raise RuntimeError("unexpected failure")

        monkeypatch.setattr(repository, "finish_run", unexpected)
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        assert b'"code":"save_failed"' in b"".join(chunks)
        assert b'"saved":false' in b"".join(chunks)
        assert b'"status":"succeeded"' in b"".join(chunks)
        assert session_id in service.save_failed
        with pytest.raises(ChatOccupied):
            await service.send(session_id, "again", "request")
        assert len(manager.requests) == 1
        await service.close()

    asyncio.run(scenario())


def test_slow_consumer_closes_bounded_channel():
    channel = EventChannel("session", "run", event_limit=128, byte_limit=1024 * 1024)
    for _ in range(128):
        channel.emit("output", {"text": "one"})
    assert len(channel.events) == 128
    assert not channel.closed
    channel.emit("output", {"text": "three"})
    assert channel.closed
    assert channel.size == 0
    assert not channel.events


def test_byte_limit_closes_display_without_growing_queue():
    limit = 1024 * 1024
    channel = EventChannel("session", "run", event_limit=128, byte_limit=limit)
    probe = EventChannel("session", "run", event_limit=128, byte_limit=limit)
    probe.emit("output", {"text": ""})
    overhead = probe.size
    channel.emit("output", {"text": "x" * (limit - overhead)})
    assert channel.size == limit
    assert not channel.closed
    channel.emit("output", {"text": ""})
    assert channel.closed
    assert channel.size == 0


@pytest.mark.parametrize("overflow_by", ["events", "bytes"])
def test_full_sse_queue_still_drains_runtime_and_saves_result(tmp_path, monkeypatch, overflow_by):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        class BurstHandle(FinishedHandle):
            drained = False
            closed_during_output = False

            async def events(self):
                now = datetime.now(timezone.utc)
                yield RunEvent(self.run_id, 1, "started", now, {})
                count, text = (129, "x") if overflow_by == "events" else (32, "x" * 32768)
                for sequence in range(count):
                    yield RunEvent(self.run_id, sequence + 2, "output", now, {
                        "stream": "stdout", "text": text,
                    })
                    self.closed_during_output |= channel.closed
                yield RunEvent(self.run_id, count + 2, "usage", now, {
                    "source": "mock_test_data", "input_tokens": 7, "output_tokens": 3,
                })
                yield RunEvent(self.run_id, count + 3, "finished", now, {})
                self.drained = True

            async def wait(self):
                assert self.drained
                return await super().wait()

        handle = BurstHandle()

        def submit(request):
            manager.requests.append(request)
            return handle

        monkeypatch.setattr(manager, "submit", submit)
        channel = await service.send(session_id, "hello", "request")
        await asyncio.gather(*service.tasks)
        history = repository.messages(session_id)
        assert handle.closed_during_output
        assert handle.drained and not handle.cancelled
        assert channel.closed and not channel.events and channel.size == 0
        assert history["status"] == "idle"
        assert history["messages"][-1]["content"] == "你好"
        assert history["messages"][-1]["status"] == "succeeded"
        assert history["messages"][-1]["usage"]["input_tokens"] == 7
        assert len(manager.requests) == 1
        await service.close()

    asyncio.run(scenario())


def test_large_final_reply_is_capped_by_utf8_bytes(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        class LongHandle(FinishedHandle):
            async def wait(self):
                result = await super().wait()
                return RunResult(
                    result.run_id, result.status, result.started_at, result.ended_at, result.exit_code,
                    text="學" * 400000, session_id=result.session_id,
                )

        monkeypatch.setattr(manager, "submit", lambda request: LongHandle())
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        history = repository.messages(session_id)
        answer = history["messages"][-1]
        assert len(answer["content"].encode("utf-8")) == 1048575
        assert answer["truncated"] is True
        assert b'"truncated":true' in b"".join(chunks)
        await service.close()

    asyncio.run(scenario())


def test_background_registration_failure_is_persisted(tmp_path, monkeypatch):
    async def scenario():
        service, repository, manager = build_service(tmp_path)
        session_id = repository.create_session()["session_id"]

        def fail_task(coroutine):
            raise RuntimeError("registration failed")

        monkeypatch.setattr(asyncio, "create_task", fail_task)
        channel = await service.send(session_id, "hello", "request")
        chunks = await collect(channel)
        assert b'"code":"start_failed"' in b"".join(chunks)
        assert b'"saved":true' in b"".join(chunks)
        assert repository.messages(session_id)["messages"][-1]["status"] == "failed"
        assert not manager.requests
        await service.close()

    asyncio.run(scenario())
