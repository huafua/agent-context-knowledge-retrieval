import asyncio
import json
from datetime import datetime, timezone

from fastapi.testclient import TestClient
from pydantic import SecretStr
from sqlalchemy import create_engine
from sqlalchemy.pool import StaticPool

import app.main as main
from app.db.base import Base
from app.runtime.manager import RuntimeManager
from app.runtime.contracts import RunResult


class FinishedProcess:
    def __init__(self):
        self.process = self
        self.returncode = 0
        self.resource_id = "private-resource"
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.stdout.feed_data(
            b'{"type":"output","text":"hello"}\n'
            b'{"type":"result","text":"done","session_id":"mock-session-test"}\n'
        )
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self.input_task = asyncio.create_task(asyncio.sleep(0))

    async def wait(self):
        return 0

    async def cleanup(self):
        return True


class FinishedEnvironment:
    def check(self):
        pass

    async def start(self, launch, stop_requested):
        return FinishedProcess()


def configured_app(monkeypatch, tmp_path):
    settings = main.settings.model_copy(update={
        "runtime_api_enabled": False,
        "chat_enabled": True,
        "chat_adapter": "mock",
        "chat_environment": "local",
        "chat_model_id": None,
        "runtime_workspace_root": tmp_path,
    })
    monkeypatch.setattr(main, "settings", settings)
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    monkeypatch.setattr(main, "get_engine", lambda: engine)

    def create_manager(config):
        manager = RuntimeManager(config.runtime_workspace_root)
        manager._environment = FinishedEnvironment()
        return manager

    monkeypatch.setattr(main, "create_runtime", create_manager)
    return main.create_app()


def test_chat_round_trip_uses_runtime_and_keeps_private_ids_private(monkeypatch, tmp_path):
    with TestClient(configured_app(monkeypatch, tmp_path), base_url="http://localhost:8000") as client:
        assert client.post("/api/v1/runtime/runs", json={"goal": "test"}).status_code == 404
        created = client.post("/api/v1/chat/sessions", json={})
        assert created.status_code == 201
        session_id = created.json()["data"]["session_id"]
        response = client.post(f"/api/v1/chat/sessions/{session_id}/messages", json={"content": "hello"})
        assert response.status_code == 200
        events = [
            json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")
        ]
        assert events[0]["type"] == "accepted"
        assert events[-1]["type"] == "finished"
        assert events[-1]["data"] == {"status": "succeeded", "saved": True, "truncated": False}
        assert [event["sequence"] for event in events] == list(range(1, len(events) + 1))
        history = client.get(f"/api/v1/chat/sessions/{session_id}/messages").json()["data"]
        assert [message["content"] for message in history["messages"]] == ["hello", "done"]
        assert history["status"] == "idle"
        assert "mock-session-test" not in repr(history)
        assert "private-resource" not in repr(history)
        second = client.post(f"/api/v1/chat/sessions/{session_id}/messages", json={"content": "again"})
        assert '"status":"succeeded"' in second.text


def test_chat_rejects_cross_origin_invalid_content_and_unknown_sessions(monkeypatch, tmp_path):
    with TestClient(configured_app(monkeypatch, tmp_path), base_url="http://localhost:8000") as client:
        assert client.post(
            "/api/v1/chat/sessions", json={}, headers={"Origin": "http://attacker.example"}
        ).status_code == 403
        assert client.post(
            "/api/v1/chat/sessions", content="{}", headers={"Content-Type": "text/plain"}
        ).status_code == 415
        assert client.get(
            "/api/v1/chat/sessions", headers={"Host": "attacker.example"}
        ).status_code == 403
        session_id = client.post("/api/v1/chat/sessions", json={}).json()["data"]["session_id"]
        assert client.post(
            f"/api/v1/chat/sessions/{session_id}/messages", json={"content": " "}
        ).status_code == 422
        assert client.post(
            f"/api/v1/chat/sessions/{session_id}/messages", json={"content": "學" * 10923}
        ).status_code == 422
        assert client.get(
            "/api/v1/chat/sessions/00000000-0000-0000-0000-000000000000/messages"
        ).status_code == 404


def test_chat_occupied_session_returns_conflict_without_adding_messages(monkeypatch, tmp_path):
    app = configured_app(monkeypatch, tmp_path)
    with TestClient(app, base_url="http://localhost:8000") as client:
        session_id = client.post("/api/v1/chat/sessions", json={}).json()["data"]["session_id"]
        app.state.chat_service.repository.begin_run(session_id, "first", {})
        response = client.post(
            f"/api/v1/chat/sessions/{session_id}/messages", json={"content": "second"},
        )
        assert response.status_code == 409
        history = client.get(f"/api/v1/chat/sessions/{session_id}/messages").json()["data"]
        assert history["status"] == "running"
        assert len(history["messages"]) == 2


def test_cleanup_retry_requires_admin_token_and_confirmed_runtime_cleanup(monkeypatch, tmp_path):
    app = configured_app(monkeypatch, tmp_path)
    token = "test-admin-token-32-bytes-minimum"
    monkeypatch.setattr(main, "settings", main.settings.model_copy(update={
        "chat_admin_token": SecretStr(token),
    }))
    with TestClient(app, base_url="http://localhost:8000") as client:
        session_id = client.post("/api/v1/chat/sessions", json={}).json()["data"]["session_id"]
        service = app.state.chat_service
        accepted = service.repository.begin_run(session_id, "hello", {})
        service.repository.attach_runtime(accepted.run_id, "runtime-private")
        now = datetime.now(timezone.utc)
        result = RunResult(
            "runtime-private", "failed", now, now, None, session_id="mock-session-test",
            error="cleanup_unconfirmed", resource_id="pid:123",
        )
        service.repository.finish_run(accepted, result, "", False, "mock", service.environment_id, None)
        endpoint = f"/api/v1/chat/sessions/{session_id}/retry-cleanup"
        assert client.post(endpoint, json={}).status_code == 401
        assert client.post(endpoint, json={}, headers={"Authorization": "Bearer wrong"}).status_code == 401
        assert client.post(endpoint, json={}, headers={"Authorization": f"Bearer {token}"}).status_code == 409
        assert service.repository.messages(session_id)["status"] == "blocked"

        async def confirmed(runtime_id):
            assert runtime_id == "runtime-private"
            return True

        monkeypatch.setattr(service.manager, "retry_cleanup", confirmed)
        response = client.post(endpoint, json={}, headers={"Authorization": f"Bearer {token}"})
        assert response.status_code == 200
        assert response.json()["data"]["confirmed"] is True
        assert service.repository.messages(session_id)["status"] == "idle"
        assert "runtime-private" not in response.text
        assert "pid:123" not in response.text
