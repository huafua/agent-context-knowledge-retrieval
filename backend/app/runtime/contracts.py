from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal


Status = Literal["succeeded", "failed", "cancelled", "timed_out"]


@dataclass(frozen=True)
class RunRequest:
    goal: str
    workspace: Path
    timeout: float | None = None
    adapter: str = "mock"
    environment: str = "local"
    session_id: str | None = None
    model_id: str | None = None
    context_materials: tuple[str, ...] = ()
    request_id: str | None = None


@dataclass(frozen=True)
class RunResult:
    run_id: str
    status: Status
    started_at: datetime | None
    ended_at: datetime
    exit_code: int | None
    text: str | None = None
    session_id: str | None = None
    usage: dict | None = None
    error: str | None = None
    resource_id: str | None = None
    exit_code_reason: str | None = None


@dataclass(frozen=True)
class RunEvent:
    run_id: str
    sequence: int
    type: str
    timestamp: datetime
    data: dict
