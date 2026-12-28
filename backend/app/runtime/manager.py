import asyncio
import json
import logging
import math
import os
import shutil
from collections import deque
from collections.abc import AsyncIterator
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from .adapters import ClaudeAdapter, MockAdapter
from .contracts import RunEvent, RunRequest, RunResult
from .docker import DockerEnvironment, DockerStartError, retry_cleanup as retry_docker_cleanup
from .local import CancelledBeforeStart, Launch, LocalEnvironment, LocalStartError

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _workspace(path: Path, root: Path) -> Path:
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("workspace root is not a directory")
    candidate = path if path.is_absolute() else root / path
    candidate = Path(os.path.abspath(candidate))
    try:
        relative = candidate.relative_to(root)
    except ValueError as exc:
        raise ValueError("workspace is outside the configured root") from exc
    current = root
    for component in relative.parts:
        current = current / component
        if current.is_symlink():
            raise ValueError("workspace symlinks are not allowed")
    if not candidate.is_dir():
        raise ValueError("workspace does not exist or is not a directory")
    return candidate


class RunHandle:
    def __init__(self, run_id: str, request: RunRequest, limit: int):
        self.run_id = run_id
        self.request = request
        self.state = "created"
        self._events: deque[tuple[RunEvent, int]] = deque()
        self._size = 0
        self._limit = limit
        self._sequence = 0
        self._wake = asyncio.Event()
        self._stop = asyncio.Event()
        self._reason: str | None = None
        self._consumer = False
        self._truncated = False
        self._result: asyncio.Future[RunResult] = asyncio.get_running_loop().create_future()
        self._process = None
        self._released = False
        self._cleanup_confirmed = False
        self._task: asyncio.Task | None = None

    def _emit(self, kind: str, data: dict, *, display: bool = False) -> None:
        event = RunEvent(self.run_id, self._sequence + 1, kind, _now(), data)
        size = len(json.dumps(
            {
                "run_id": event.run_id,
                "sequence": event.sequence,
                "type": event.type,
                "timestamp": event.timestamp.isoformat(),
                "data": event.data,
            },
            ensure_ascii=False,
        ).encode("utf-8"))
        if display and (self._truncated or self._size + size > self._limit - 1024):
            if not self._truncated:
                self._truncated = True
                self._emit("output", {"stream": "runtime", "text": "[展示輸出已截斷]"})
            return
        self._sequence += 1
        self._events.append((event, size))
        self._size += size
        self._wake.set()

    def _ensure_available(self) -> None:
        if self._released:
            raise LookupError("run does not exist or has been reclaimed")

    def events(self) -> AsyncIterator[RunEvent]:
        self._ensure_available()
        if self._consumer:
            raise RuntimeError("only one event consumer is allowed")
        self._consumer = True
        return self._read_events()

    async def _read_events(self) -> AsyncIterator[RunEvent]:
        while True:
            self._ensure_available()
            if self._events:
                event, size = self._events.popleft()
                self._size -= size
                if event.type == "finished":
                    event = replace(event, data={**event.data, "result": self._result.result()})
                yield event
                continue
            if self._result.done():
                return
            self._wake.clear()
            await self._wake.wait()

    def result_nowait(self) -> RunResult | None:
        self._ensure_available()
        return self._result.result() if self._result.done() else None

    @property
    def resource_id(self) -> str | None:
        self._ensure_available()
        return self._process.resource_id if self._process is not None else None

    async def wait(self) -> RunResult:
        self._ensure_available()
        return await asyncio.shield(self._result)

    def _request_stop(self, reason: str) -> None:
        if self._result.done() or self._reason is not None:
            return
        if self._process is not None and self._process.process.returncode is not None:
            return
        self._reason = reason
        self._stop.set()

    def cancel(self) -> None:
        self._ensure_available()
        self._request_stop("cancelled")


class RuntimeManager:
    def __init__(
        self,
        workspace_root: Path,
        *,
        event_limit: int = 1024 * 1024,
        record_limit: int = 4 * 1024 * 1024,
        output_limit: int = 64 * 1024,
        retention: float = 600,
        stop_grace: float = 5,
        force_wait: float = 5,
        default_timeout: float = 120,
        mock_scenario: str = "success",
        docker_image: str | None = None,
        claude_executable: str | None = None,
        claude_environment: dict[str, str] | None = None,
        claude_tools_enabled: bool = True,
        claude_max_budget_usd: float | None = None,
    ):
        if event_limit < 2048 or record_limit < 1 or output_limit < 32:
            raise ValueError("event limit must be at least 2048 bytes; output limit at least 32 bytes")
        if any(not math.isfinite(value) or value <= 0 for value in (retention, stop_grace, force_wait, default_timeout)):
            raise ValueError("timeouts must be positive")
        if mock_scenario not in {
            "success", "failure", "slow", "resistant", "fragmented", "flood", "streams",
            "stderr_secret", "long", "unknown", "leader_exits",
        }:
            raise ValueError("unknown mock scenario")
        self.root = Path(workspace_root).resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError("workspace root is not a directory")
        self.event_limit = event_limit
        self.record_limit = record_limit
        self.output_limit = output_limit
        self.retention = retention
        self.stop_grace = stop_grace
        self.force_wait = force_wait
        self.default_timeout = default_timeout
        self.mock_scenario = mock_scenario
        self.docker_image = docker_image
        self.claude_executable = claude_executable
        self.claude_environment = dict(claude_environment or {})
        if claude_max_budget_usd is not None and (
            not math.isfinite(claude_max_budget_usd) or claude_max_budget_usd <= 0
        ):
            raise ValueError("Claude budget must be positive and finite")
        self.claude_tools_enabled = claude_tools_enabled
        self.claude_max_budget_usd = claude_max_budget_usd
        self._runs: dict[str, RunHandle] = {}
        self._environment = LocalEnvironment()

    def submit(self, request: RunRequest) -> RunHandle:
        if request.adapter not in {"mock", "claude"}:
            raise ValueError("unknown or unconfigured CLI adapter")
        if request.environment not in {"local", "docker"}:
            raise ValueError("unknown or unconfigured execution environment")
        if request.environment == "docker":
            if not self.docker_image:
                raise ValueError("Docker execution is not configured")
            environment_plugin = DockerEnvironment(self.docker_image)
            if request.session_id is not None:
                raise ValueError("Docker session restoration is not supported")
        else:
            environment_plugin = self._environment
        environment_plugin.check()
        if not request.goal or not request.goal.strip() or len(request.goal.encode("utf-8")) > 1024 * 1024:
            raise ValueError("goal must be nonempty and no larger than 1 MiB")
        timeout = request.timeout if request.timeout is not None else self.default_timeout
        if not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("timeout must be positive and finite")
        workspace = _workspace(Path(request.workspace), self.root)
        if request.environment == "docker" and "," in os.fspath(workspace):
            raise ValueError("Docker workspace paths cannot contain commas")
        if request.adapter == "mock":
            adapter = MockAdapter(self.mock_scenario, request.environment == "docker")
        else:
            if not self.claude_executable:
                raise ValueError("Claude CLI is not configured")
            if request.environment == "docker":
                raise ValueError("Claude Docker execution is not configured")
            adapter = ClaudeAdapter(
                self.claude_executable,
                tools_enabled=self.claude_tools_enabled,
                max_budget_usd=self.claude_max_budget_usd,
            )
        executable, arguments = adapter.launch(request)
        environment = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL") if key in os.environ}
        if request.adapter == "claude":
            environment.update(self.claude_environment)
        launch = Launch(executable, arguments, request.goal.encode("utf-8"), workspace, environment)
        run_id = str(uuid4())
        handle = RunHandle(run_id, request, self.event_limit)
        self._runs[run_id] = handle
        handle._task = asyncio.create_task(self._run(handle, launch, environment_plugin, adapter, timeout))
        return handle

    def get(self, run_id: str) -> RunHandle:
        try:
            return self._runs[run_id]
        except KeyError as exc:
            raise LookupError("run does not exist or has been reclaimed") from exc

    async def self_check(self) -> dict:
        docker = await DockerEnvironment(self.docker_image or "").probe()
        try:
            self._environment.check()
            local_available = True
        except RuntimeError:
            local_available = False
        return {
            "adapters": {
                "mock": {
                    "registered": True,
                    "available": True,
                    "capabilities": {
                        "model_selection": False,
                        "session_resume": ["local"],
                        "context_materials": False,
                        "usage": "mock_test_data",
                    },
                },
                "claude": {
                    "registered": bool(self.claude_executable),
                    "available": bool(self.claude_executable and shutil.which(self.claude_executable)),
                    "protocol_verified": False,
                    "capabilities": {
                        "model_selection": "unverified",
                        "session_resume": "local_unverified",
                        "context_materials": False,
                        "usage": "unverified_semantics",
                    },
                },
            },
            "environments": {
                "local": {
                    "registered": True,
                    "available": local_available,
                    "external_service_required": False,
                    "isolated": False,
                },
                "docker": {
                    "registered": bool(self.docker_image),
                    "external_service_required": True,
                    "isolated": "container; not a strong security boundary",
                    **docker,
                },
            },
        }

    def release(self, run_id: str) -> None:
        handle = self.get(run_id)
        if not handle._result.done():
            raise RuntimeError("cannot release an active run")
        if handle._result.result().error == "cleanup_unconfirmed" and not handle._cleanup_confirmed:
            raise RuntimeError("cannot release a run whose cleanup is unconfirmed")
        self._runs.pop(run_id)
        handle._released = True
        handle._events.clear()
        handle._wake.set()

    def _reclaim(self, handle: RunHandle) -> None:
        if handle.run_id in self._runs and (
            handle._result.result().error != "cleanup_unconfirmed" or handle._cleanup_confirmed
        ):
            self.release(handle.run_id)

    async def retry_cleanup(self, run_id: str) -> bool:
        handle = self.get(run_id)
        if not handle._result.done() or handle._result.result().error != "cleanup_unconfirmed":
            raise RuntimeError("run has no unconfirmed cleanup")
        if handle._cleanup_confirmed:
            return True
        if handle._process is not None:
            confirmed = await handle._process.retry_cleanup(self.stop_grace, self.force_wait)
        elif handle.request.environment == "docker" and handle._result.result().resource_id:
            confirmed = await retry_docker_cleanup(
                handle._result.result().resource_id, self.stop_grace, self.force_wait
            )
        else:
            confirmed = False
        if confirmed:
            handle._cleanup_confirmed = True
            asyncio.get_running_loop().call_later(self.retention, self._reclaim, handle)
        return confirmed

    async def close(self) -> list[str]:
        for handle in list(self._runs.values()):
            if not handle._result.done():
                handle._request_stop("cancelled")
        tasks = [h._task for h in self._runs.values() if h._task is not None]
        if tasks:
            await asyncio.gather(*tasks)
        return [
            result.resource_id
            for h in self._runs.values()
            if (result := h._result.result()).error == "cleanup_unconfirmed"
            and result.resource_id and not h._cleanup_confirmed
        ]

    async def _run(self, handle: RunHandle, launch: Launch, environment_plugin, adapter, timeout: float) -> None:
        started = None
        error = None
        exit_code = None
        resource_id = None
        protocol_error = False
        unknown_logged = False
        readers = []
        waiter = None
        stopper = None
        timer = asyncio.get_running_loop().call_later(
            timeout, handle._request_stop, "timed_out"
        )

        async def read_stream(stream, name: str) -> None:
            nonlocal protocol_error
            pending = bytearray()
            over_limit = False
            while True:
                chunk = await stream.read(65536)
                if not chunk:
                    break
                parts = chunk.split(b"\n")
                for index, part in enumerate(parts):
                    if not over_limit:
                        pending.extend(part)
                        if len(pending) > self.record_limit:
                            pending.clear()
                            over_limit = True
                            protocol_error = True
                            handle._request_stop("protocol_error")
                    if index < len(parts) - 1:
                        if not over_limit:
                            parse_line(bytes(pending).rstrip(b"\r"), name)
                        pending.clear()
                        over_limit = False
            if pending and not over_limit:
                parse_line(bytes(pending), name)

        def display(text: str, stream: str) -> None:
            encoded = text.encode("utf-8")
            truncated = False
            if len(encoded) > self.output_limit:
                suffix = " [output truncated]"
                prefix = self.output_limit - len(suffix.encode("utf-8"))
                text = encoded[:prefix].decode("utf-8", errors="ignore") + suffix
                truncated = True
            handle._emit("output", {"stream": stream, "text": text, "truncated": truncated}, display=True)

        def parse_line(line: bytes, stream: str) -> None:
            nonlocal protocol_error, unknown_logged
            try:
                text = line.decode("utf-8")
                if stream == "stderr":
                    display(text, stream)
                    return
                record = json.loads(text)
                if not isinstance(record, dict):
                    raise ValueError("record is not an object")
                if record.get("type") not in adapter.known_types and not unknown_logged:
                    logger.info(
                        "runtime_unknown_event",
                        extra={
                            "run_id": handle.run_id,
                            "request_id": handle.request.request_id,
                            "event_type": "unknown",
                        },
                    )
                    unknown_logged = True
                for kind, data in adapter.parse(record):
                    if kind == "output":
                        display(data["text"], stream)
                    elif kind == "usage":
                        handle._emit("usage", data, display=True)
                if adapter.text is not None and len(adapter.text.encode("utf-8")) > self.record_limit:
                    raise ValueError("result exceeds limit")
            except (UnicodeDecodeError, ValueError, TypeError):
                protocol_error = True
                handle._request_stop("protocol_error")

        try:
            handle.state = "starting"
            if handle._reason is None:
                handle._process = await environment_plugin.start(launch, handle._stop)
                resource_id = handle._process.resource_id
                started = _now()
                handle.state = "running"
                handle._emit("started", {})
                readers = [
                    asyncio.create_task(read_stream(handle._process.stdout, "stdout")),
                    asyncio.create_task(read_stream(handle._process.stderr, "stderr")),
                ]
                waiter = asyncio.create_task(handle._process.wait())
                stopper = asyncio.create_task(handle._stop.wait())
                await asyncio.wait((waiter, stopper), return_when=asyncio.FIRST_COMPLETED)
                if handle._reason is not None:
                    handle.state = "stopping"
                    if not await handle._process.stop(self.stop_grace, self.force_wait):
                        error = "cleanup_unconfirmed"
                if waiter.done():
                    exit_code = waiter.result()
                elif error != "cleanup_unconfirmed":
                    try:
                        exit_code = await asyncio.wait_for(asyncio.shield(waiter), self.force_wait)
                    except TimeoutError:
                        try:
                            handle._process.process.kill()
                        except ProcessLookupError:
                            pass
                        await handle._process.process.wait()
                stopper.cancel()
                if error != "cleanup_unconfirmed" and not await handle._process.cleanup():
                    error = "cleanup_unconfirmed"
                if error == "cleanup_unconfirmed":
                    for task in readers:
                        task.cancel()
                    handle._process.input_task.cancel()
                    waiter.cancel()
                reader_results = await asyncio.gather(*readers, return_exceptions=True)
                if error is None and any(isinstance(item, BaseException) for item in reader_results):
                    error = "stream_error"
                input_result = await asyncio.gather(handle._process.input_task, return_exceptions=True)
                if error is None and isinstance(input_result[0], BaseException):
                    error = "stdin_error"
                await asyncio.gather(waiter, stopper, return_exceptions=True)
        except CancelledBeforeStart:
            pass
        except Exception as exc:
            error = "start_failed" if handle._process is None else "runtime_error"
            if isinstance(exc, LocalStartError):
                handle._process = exc.process
                resource_id = exc.process.resource_id
            if isinstance(exc, DockerStartError) and exc.resource_id:
                resource_id = exc.resource_id
                error = "cleanup_unconfirmed"
            logger.error(
                "runtime_failed",
                extra={
                    "run_id": handle.run_id,
                    "request_id": handle.request.request_id,
                    "error_type": type(exc).__name__,
                },
            )
            if handle._process is not None:
                try:
                    stopped = await handle._process.stop(self.stop_grace, self.force_wait)
                    cleaned = stopped and await handle._process.cleanup()
                except Exception as cleanup_exc:
                    cleaned = False
                    logger.error(
                        "runtime_cleanup_failed",
                        extra={
                            "run_id": handle.run_id,
                            "request_id": handle.request.request_id,
                            "error_type": type(cleanup_exc).__name__,
                        },
                    )
                if not cleaned:
                    error = "cleanup_unconfirmed"
                tasks = readers + [
                    task for task in (waiter, stopper, handle._process.input_task) if task is not None
                ]
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        finally:
            timer.cancel()
        if error is not None:
            status = "failed"
        elif handle._reason in {"cancelled", "timed_out"}:
            status = handle._reason
        elif protocol_error or handle._reason == "protocol_error":
            status, error = "failed", "protocol_error"
        elif exit_code != 0:
            status, error = "failed", "process_failed"
        elif adapter.is_error:
            status, error = "failed", "adapter_error"
        elif not adapter.has_result:
            status, error = "failed", "missing_result"
        else:
            status = "succeeded"
        if error:
            handle._emit("error", {"category": error})
        if error == "cleanup_unconfirmed":
            logger.error(
                "runtime_cleanup_unconfirmed",
                extra={
                    "run_id": handle.run_id,
                    "request_id": handle.request.request_id,
                    "resource_id": resource_id,
                },
            )
        result = RunResult(
            handle.run_id, status, started, _now(), exit_code,
            adapter.text, adapter.session_id, adapter.usage, error, resource_id,
            None if exit_code is not None else (
                "process_not_started" if started is None
                else "exit_unconfirmed" if error == "cleanup_unconfirmed"
                else "exit_code_unavailable"
            ),
        )
        handle.state = status
        handle._emit("finished", {"status": status})
        handle._result.set_result(result)
        handle._wake.set()
        logger.info("runtime_finished", extra={"run_id": handle.run_id, "request_id": handle.request.request_id})
        asyncio.get_running_loop().call_later(self.retention, self._reclaim, handle)
