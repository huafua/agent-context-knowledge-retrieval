import asyncio
import os
import re
import shutil
import time
from uuid import uuid4

from .local import CancelledBeforeStart, Launch


class DockerStartError(RuntimeError):
    def __init__(self, resource_id: str | None = None):
        super().__init__("Docker container could not be started")
        self.resource_id = resource_id


async def _docker(*args: str, timeout: float = 15) -> tuple[int, bytes]:
    process = await asyncio.create_subprocess_exec(
        "docker", *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout)
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()
        raise
    return process.returncode, stdout


class DockerProcess:
    def __init__(self, process: asyncio.subprocess.Process, container_id: str, stdin: bytes):
        self.process = process
        self.container_id = container_id
        self.resource_id = f"container:{container_id}"
        self.input_task = asyncio.create_task(self._write_stdin(stdin))

    async def _write_stdin(self, data: bytes) -> None:
        assert self.process.stdin is not None
        try:
            self.process.stdin.write(data)
            await self.process.stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self.process.stdin.close()

    @property
    def stdout(self):
        return self.process.stdout

    @property
    def stderr(self):
        return self.process.stderr

    async def wait(self) -> int:
        return await self.process.wait()

    async def stop(self, grace: float, force_wait: float) -> bool:
        try:
            await _docker("stop", "--time", str(max(0, int(grace))), self.container_id, timeout=grace)
        except (TimeoutError, OSError):
            pass
        deadline = time.monotonic() + force_wait
        try:
            code, state = await _docker(
                "inspect", "-f", "{{.State.Running}}", self.container_id,
                timeout=max(0.01, deadline - time.monotonic()),
            )
            if code == 0 and state.strip() == b"true":
                await _docker("kill", self.container_id, timeout=max(0.01, deadline - time.monotonic()))
            while time.monotonic() < deadline:
                code, state = await _docker(
                    "inspect", "-f", "{{.State.Running}}", self.container_id,
                    timeout=max(0.01, deadline - time.monotonic()),
                )
                if code == 0 and state.strip() == b"false":
                    return True
                await asyncio.sleep(0.1)
            return False
        except (TimeoutError, OSError):
            return False

    async def cleanup(self) -> bool:
        try:
            code, state = await _docker("inspect", "-f", "{{.State.Running}}", self.container_id)
            if code != 0 or state.strip() != b"false":
                return False
            code, _ = await _docker("rm", self.container_id)
            return code == 0
        except (TimeoutError, OSError):
            return False

    async def retry_cleanup(self, grace: float, force_wait: float) -> bool:
        return await retry_cleanup(self.resource_id, grace, force_wait)


async def retry_cleanup(resource_id: str, grace: float, force_wait: float) -> bool:
    if resource_id.startswith("container:"):
        container_id = resource_id.removeprefix("container:")
        if not re.fullmatch(r"[a-f0-9]{64}", container_id):
            return False
        selector = f"id={container_id}"
    elif resource_id.startswith("unconfirmed-container-name:"):
        name = resource_id.removeprefix("unconfirmed-container-name:")
        if not re.fullmatch(r"superagent-run-[a-f0-9]{32}", name):
            return False
        selector = f"name=^/{name}$"
    else:
        return False
    try:
        code, output = await _docker("ps", "-aq", "--no-trunc", "--filter", selector)
        if code:
            return False
        ids = output.decode("ascii").split()
        if not ids:
            return True
        if len(ids) != 1 or not re.fullmatch(r"[a-f0-9]{64}", ids[0]):
            return False
        container_id = ids[0]
        await _docker("stop", "--time", str(max(0, int(grace))), container_id, timeout=grace + 5)
        code, state = await _docker("inspect", "-f", "{{.State.Running}}", container_id)
        if code or state.strip() not in {b"true", b"false"}:
            return False
        if state.strip() == b"true":
            await _docker("kill", container_id, timeout=force_wait)
        code, _ = await _docker("rm", container_id, timeout=force_wait + 5)
        return code == 0
    except (TimeoutError, OSError, UnicodeDecodeError):
        return False


class DockerEnvironment:
    name = "docker"

    def __init__(self, image: str):
        self.image = image

    def check(self) -> None:
        if not shutil.which("docker"):
            raise RuntimeError("Docker CLI is unavailable")

    async def probe(self) -> dict[str, bool]:
        result = {"cli_available": bool(shutil.which("docker")), "engine_available": False, "image_available": False}
        if not result["cli_available"]:
            return result
        try:
            code, _ = await _docker("info", "--format", "{{.ServerVersion}}", timeout=10)
            result["engine_available"] = code == 0
            if result["engine_available"] and self.image:
                code, _ = await _docker("image", "inspect", self.image, timeout=10)
                result["image_available"] = code == 0
        except (OSError, TimeoutError):
            pass
        return result

    async def start(self, launch: Launch, stop_requested: asyncio.Event) -> DockerProcess:
        for args in (("info", "--format", "{{.ServerVersion}}"), ("image", "inspect", self.image)):
            try:
                code, _ = await _docker(*args, timeout=10)
            except (OSError, TimeoutError) as exc:
                raise RuntimeError("Docker self-check failed") from exc
            if code:
                raise RuntimeError("Docker Engine or configured image is unavailable")
            if stop_requested.is_set():
                raise CancelledBeforeStart()
        name = f"superagent-run-{uuid4().hex}"
        uid = os.getuid() if hasattr(os, "getuid") and os.getuid() else 65534
        gid = os.getgid() if hasattr(os, "getgid") and os.getgid() else 65534
        try:
            code, output = await _docker(
                "create", "-i", "--name", name,
                "--network", "none", "--read-only",
                "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                "--pids-limit", "64", "--memory", "256m", "--cpus", "1",
                "--user", f"{uid}:{gid}", "--workdir", "/workspace",
                "--mount", f"type=bind,src={launch.workspace},dst=/workspace",
                self.image, launch.executable, *launch.arguments,
                timeout=30,
            )
        except (TimeoutError, OSError) as exc:
            raise DockerStartError(f"unconfirmed-container-name:{name}") from exc
        container_id = output.decode("ascii", errors="ignore").strip()
        if code != 0 or not re.fullmatch(r"[a-f0-9]{64}", container_id):
            raise DockerStartError(f"unconfirmed-container-name:{name}")
        if stop_requested.is_set():
            try:
                code, _ = await _docker("rm", container_id)
            except (TimeoutError, OSError):
                code = 1
            if code:
                raise DockerStartError(f"container:{container_id}")
            raise CancelledBeforeStart()
        try:
            process = await asyncio.create_subprocess_exec(
                "docker", "start", "-ai", container_id,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except (OSError, ValueError) as exc:
            try:
                code, _ = await _docker("rm", "-f", container_id)
            except (TimeoutError, OSError):
                code = 1
            raise DockerStartError(f"container:{container_id}" if code else None) from exc
        handle = DockerProcess(process, container_id, launch.stdin)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                code, started_at = await _docker("inspect", "-f", "{{.State.StartedAt}}", container_id)
            except (TimeoutError, OSError):
                break
            if code == 0 and started_at.strip() and not started_at.startswith(b"0001-01-01"):
                return handle
            if process.returncode is not None:
                break
            await asyncio.sleep(0.05)
        try:
            code, _ = await _docker("rm", "-f", container_id)
        except (TimeoutError, OSError):
            code = 1
        if process.returncode is None:
            try:
                process.kill()
            except ProcessLookupError:
                pass
        await process.wait()
        await asyncio.gather(handle.input_task, return_exceptions=True)
        raise DockerStartError(f"container:{container_id}" if code else None)
