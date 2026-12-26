import asyncio
import os
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Launch:
    executable: str
    arguments: tuple[str, ...]
    stdin: bytes
    workspace: Path
    environment: dict[str, str]


class CancelledBeforeStart(Exception):
    pass


class LocalStartError(RuntimeError):
    def __init__(self, process: "LocalProcess"):
        super().__init__("Local process stream setup failed")
        self.process = process


class PinnedChild:
    def __init__(self, child: subprocess.Popen):
        self.child = child
        self.pid = child.pid
        self.identity_lost = False
        self.reaped = False

    @property
    def returncode(self) -> int | None:
        if self.reaped:
            return self.child.returncode
        try:
            info = os.waitid(os.P_PID, self.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
        except ChildProcessError:
            self.identity_lost = True
            return None
        if info is None:
            return None
        return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status

    async def wait(self) -> int:
        while True:
            code = self.returncode
            if code is not None:
                return code
            if self.identity_lost:
                raise RuntimeError("local child identity is no longer available")
            await asyncio.sleep(0.02)

    async def reap(self) -> int:
        await self.wait()
        code = self.child.wait()
        self.reaped = True
        return code

    def kill(self) -> None:
        if self.reaped or self.identity_lost:
            raise ProcessLookupError(self.pid)
        os.kill(self.pid, signal.SIGKILL)


class LocalProcess:
    def __init__(self, child: subprocess.Popen):
        self.process = PinnedChild(child)
        self.resource_id = f"pid:{child.pid}"
        self._stdout = None
        self._stderr = None
        self._stdin = None
        self._transports = []
        self.input_task = asyncio.create_task(asyncio.sleep(0))

    async def connect(self, stdin: bytes) -> None:
        loop = asyncio.get_running_loop()
        connected = set()
        try:
            for name in ("stdout", "stderr"):
                reader = asyncio.StreamReader()
                pipe = getattr(self.process.child, name)
                transport, _ = await loop.connect_read_pipe(
                    lambda: asyncio.StreamReaderProtocol(reader), pipe
                )
                self._transports.append(transport)
                connected.add(name)
                setattr(self, f"_{name}", reader)
            protocol = asyncio.streams.FlowControlMixin(loop=loop)
            transport, _ = await loop.connect_write_pipe(lambda: protocol, self.process.child.stdin)
            self._transports.append(transport)
            connected.add("stdin")
            self._stdin = asyncio.StreamWriter(transport, protocol, None, loop)
            self.input_task = asyncio.create_task(self._write_stdin(stdin))
        except Exception as exc:
            for transport in self._transports:
                transport.close()
            for name in ("stdin", "stdout", "stderr"):
                pipe = getattr(self.process.child, name)
                if name not in connected and pipe is not None:
                    pipe.close()
            raise LocalStartError(self) from exc

    async def _write_stdin(self, data: bytes) -> None:
        assert self._stdin is not None
        try:
            self._stdin.write(data)
            await self._stdin.drain()
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            self._stdin.close()

    @property
    def stdout(self):
        return self._stdout

    @property
    def stderr(self):
        return self._stderr

    async def wait(self) -> int:
        return await self.process.wait()

    async def stop(self, grace: float, force_wait: float) -> bool:
        pgid = self.process.pid
        if self.process.reaped:
            return await self.cleanup()
        _ = self.process.returncode
        if self.process.identity_lost:
            return False
        try:
            os.killpg(pgid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        await asyncio.sleep(grace)
        _ = self.process.returncode
        if self.process.identity_lost:
            return False
        try:
            os.killpg(pgid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + force_wait
        try:
            await asyncio.wait_for(self.process.reap(), force_wait)
        except (TimeoutError, ChildProcessError, RuntimeError):
            return False
        return await self._wait_group_exit(deadline)

    async def cleanup(self) -> bool:
        if self.process.identity_lost:
            return False
        if not self.process.reaped:
            if self.process.returncode is None:
                return False
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                await self.process.reap()
            except (ChildProcessError, RuntimeError):
                return False
        return await self._wait_group_exit(time.monotonic() + 5)

    async def _wait_group_exit(self, deadline: float) -> bool:
        while time.monotonic() < deadline:
            if self._group_stopped():
                return True
            await asyncio.sleep(min(0.05, max(0, deadline - time.monotonic())))
        return self._group_stopped()

    def _group_stopped(self) -> bool:
        try:
            os.killpg(self.process.pid, 0)
        except ProcessLookupError:
            return True
        if not sys.platform.startswith("linux"):
            return False
        try:
            with os.scandir("/proc") as entries:
                for entry in entries:
                    if not entry.name.isdigit():
                        continue
                    try:
                        stat = Path(entry.path, "stat").read_text()
                    except FileNotFoundError:
                        continue
                    fields = stat[stat.rfind(")") + 2:].split()
                    if len(fields) < 3:
                        return False
                    if int(fields[2]) == self.process.pid and fields[0] != "Z":
                        return False
        except (OSError, ValueError):
            return False
        return True

    async def retry_cleanup(self, grace: float, force_wait: float) -> bool:
        if not self.process.reaped and not self.process.identity_lost:
            return await self.stop(grace, force_wait)
        return await self.cleanup()


class LocalEnvironment:
    name = "local"

    def check(self) -> None:
        if (
            os.name != "posix"
            or not all(hasattr(os, name) for name in ("waitid", "WNOWAIT", "P_PID"))
            or signal.getsignal(signal.SIGCHLD) != signal.SIG_DFL
        ):
            raise RuntimeError("local execution requires POSIX waitid and the default SIGCHLD handler")

    async def start(self, launch: Launch, stop_requested: asyncio.Event) -> LocalProcess:
        self.check()
        if stop_requested.is_set():
            raise CancelledBeforeStart()
        child = subprocess.Popen(
            (launch.executable, *launch.arguments),
            cwd=launch.workspace,
            env=launch.environment,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        process = LocalProcess(child)
        await process.connect(launch.stdin)
        return process
