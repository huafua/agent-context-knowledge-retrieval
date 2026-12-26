import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr

import app.main as main
from app.runtime.manager import RuntimeManager


TEST_TOKEN = "runtime-test-token-not-a-real-secret"
AUTH = {"Authorization": f"Bearer {TEST_TOKEN}"}


class FinishedProcess:
    def __init__(self):
        self.process = self
        self.returncode = 0
        self.resource_id = "private-resource"
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.stdout.feed_data(
            b'{"type":"output","text":"hello"}\n'
            b'{"type":"result","text":"done","session_id":"private-session"}\n'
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


class RunningProcess(FinishedProcess):
    def __init__(self):
        self.process = self
        self.returncode = None
        self.resource_id = "private-resource"
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.input_task = asyncio.create_task(asyncio.sleep(0))
        self.exited = asyncio.Event()
        self.stopped = False

    async def wait(self):
        await self.exited.wait()
        return self.returncode

    async def stop(self, grace, force_wait):
        self.stopped = True
        self.returncode = -15
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self.exited.set()
        return True


class RunningEnvironment(FinishedEnvironment):
    def __init__(self):
        self.process = None

    async def start(self, launch, stop_requested):
        self.process = RunningProcess()
        return self.process


def configured_app(monkeypatch, tmp_path, environment=None):
    settings = main.settings.model_copy(update={
        "runtime_api_enabled": True,
        "runtime_api_token": SecretStr(TEST_TOKEN),
        "runtime_api_adapter": "mock",
        "runtime_api_environment": "local",
        "runtime_workspace_root": tmp_path,
    })
    monkeypatch.setattr(main, "settings", settings)

    def create_manager(config):
        manager = RuntimeManager(config.runtime_workspace_root)
        manager._environment = environment or FinishedEnvironment()
        return manager

    monkeypatch.setattr(main, "create_runtime", create_manager)
    return main.create_app()


def test_runtime_api_disabled_by_default():
    with TestClient(main.create_app()) as client:
        response = client.post("/api/v1/runtime/runs", json={"goal": "test"})
    assert response.status_code == 404


def test_runtime_api_requires_a_strong_configured_token(monkeypatch):
    settings = main.settings.model_copy(update={
        "runtime_api_enabled": True,
        "runtime_api_token": SecretStr("short"),
    })
    monkeypatch.setattr(main, "settings", settings)
    with pytest.raises(RuntimeError, match="at least 32 bytes"):
        with TestClient(main.create_app()):
            pass


def test_runtime_http_run_stream_and_security(monkeypatch, tmp_path):
    with TestClient(configured_app(monkeypatch, tmp_path)) as client:
        denied = client.post("/api/v1/runtime/runs", json={"goal": "test"})
        assert denied.status_code == 401
        assert denied.headers["www-authenticate"] == "Bearer"
        assert client.post("/api/v1/runtime/runs", headers=AUTH, json={"goal": "  "}).status_code == 422
        assert client.post(
            "/api/v1/runtime/runs", headers=AUTH, json={"goal": "test", "workspace": "/"}
        ).status_code == 422

        submitted = client.post("/api/v1/runtime/runs", headers=AUTH, json={"goal": "test"})
        assert submitted.status_code == 202
        assert submitted.json()["request_id"] == submitted.headers["X-Request-ID"]
        run_id = submitted.json()["data"]["run_id"]
        path = f"/api/v1/runtime/runs/{run_id}"
        response = client.get(f"{path}/events", headers=AUTH)
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        records = [
            json.loads(line.removeprefix("data: "))
            for line in response.text.splitlines() if line.startswith("data: ")
        ]
        assert [event["type"] for event in records] == ["started", "output", "finished"]
        assert [event["sequence"] for event in records] == [1, 2, 3]
        assert records[-1]["data"]["result"]["status"] == "succeeded"
        assert "private-resource" not in response.text
        assert "private-session" not in response.text
        assert client.get(f"{path}/events", headers=AUTH).status_code == 409
        assert client.get(f"{path}/events", headers={**AUTH, "Last-Event-ID": "1"}).status_code == 400
        status = client.get(path, headers=AUTH)
        assert status.json()["data"]["result"]["text"] == "done"
        assert "private-resource" not in status.text
        assert client.post(f"{path}/cancel", headers=AUTH).json()["data"]["accepted"] is False
        assert client.get("/api/v1/runtime/runs/00000000-0000-0000-0000-000000000000", headers=AUTH).status_code == 404


def test_cancel_active_run_and_shutdown_stops_other_runs(monkeypatch, tmp_path):
    environment = RunningEnvironment()
    with TestClient(configured_app(monkeypatch, tmp_path, environment)) as client:
        run_id = client.post("/api/v1/runtime/runs", headers=AUTH, json={"goal": "test"}).json()["data"]["run_id"]
        path = f"/api/v1/runtime/runs/{run_id}"
        deadline = time.monotonic() + 5
        while client.get(path, headers=AUTH).json()["data"]["state"] != "running":
            assert time.monotonic() < deadline
            time.sleep(0.01)
        assert client.post(f"{path}/cancel", headers=AUTH).json()["data"]["accepted"] is True
        response = client.get(f"{path}/events", headers=AUTH)
        assert '"status": "cancelled"' in response.text
        assert environment.process.stopped

        client.post("/api/v1/runtime/runs", headers=AUTH, json={"goal": "another run"})
        deadline = time.monotonic() + 5
        while environment.process.stopped:
            assert time.monotonic() < deadline
            time.sleep(0.01)
        process = environment.process
    assert process.stopped
