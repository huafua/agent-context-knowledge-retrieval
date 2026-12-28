import asyncio
import json
import os
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from app.runtime.contracts import RunRequest
from app.runtime.adapters import ClaudeAdapter, ProtocolError
from app.runtime.local import Launch, LocalEnvironment, LocalProcess
from app.runtime.manager import RuntimeManager


class ControlledProcess:
    def __init__(self, cleanup_success=True):
        self.process = self
        self.returncode = None
        self.resource_id = "test-process"
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.input_task = asyncio.create_task(asyncio.sleep(0))
        self._exit = asyncio.Event()
        self.cleanup_success = cleanup_success

    async def wait(self):
        await self._exit.wait()
        return self.returncode

    async def stop(self, grace, force_wait):
        if not self.cleanup_success:
            return False
        self.returncode = -15
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self._exit.set()
        return True

    async def cleanup(self):
        return self.cleanup_success

    async def retry_cleanup(self, grace, force_wait):
        return self.cleanup_success

    def finish(self):
        self.stdout.feed_data(b'{"type":"result","text":"done"}\n')
        self.stdout.feed_eof()
        self.stderr.feed_eof()
        self.returncode = 0
        self._exit.set()


class ControlledEnvironment:
    def __init__(self, process):
        self.process = process
        self.entered = asyncio.Event()
        self.proceed = asyncio.Event()

    def check(self):
        pass

    async def start(self, launch, stop_requested):
        self.entered.set()
        await self.proceed.wait()
        return self.process


class FailingEnvironment:
    def check(self):
        pass

    async def start(self, launch, stop_requested):
        raise OSError("test detail must not be logged")


@unittest.skipUnless(os.name == "posix", "local runtime requires POSIX process groups")
class LocalRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.manager = RuntimeManager(self.root, stop_grace=0.2, force_wait=1)

    async def asyncTearDown(self):
        await self.manager.close()
        self.directory.cleanup()

    async def test_success_and_repeated_result(self):
        handle = self.manager.submit(RunRequest("分析會員提醒規則", self.root))
        events = [event async for event in handle.events()]
        result = await handle.wait()
        self.assertIs(await handle.wait(), result)
        self.assertEqual(result.status, "succeeded")
        self.assertEqual(result.session_id, "mock-session-test")
        self.assertEqual(result.usage["source"], "mock_test_data")
        self.assertEqual([event.sequence for event in events], list(range(1, len(events) + 1)))
        self.assertEqual(events[0].type, "started")
        self.assertEqual(sum(event.type == "finished" for event in events), 1)
        handle.cancel()
        self.assertIs(await handle.wait(), result)
        with self.assertRaises(RuntimeError):
            await anext(handle.events())
        self.manager.release(handle.run_id)
        with self.assertRaises(LookupError):
            await handle.wait()

    async def test_mock_session_resume(self):
        request = RunRequest("continue", self.root, session_id="mock-session-test")
        result = await self.manager.submit(request).wait()
        self.assertEqual((result.status, result.session_id), ("succeeded", "mock-session-test"))

    async def test_forced_termination_and_retention(self):
        manager = RuntimeManager(
            self.root, mock_scenario="resistant", stop_grace=0.1, force_wait=1, retention=0.1
        )
        handle = manager.submit(RunRequest("test", self.root))
        events = handle.events()
        self.assertEqual((await anext(events)).type, "started")
        self.assertEqual((await anext(events)).type, "output")
        handle.cancel()
        result = await asyncio.wait_for(handle.wait(), 3)
        self.assertEqual((result.status, result.exit_code), ("cancelled", -9))
        await asyncio.sleep(0.2)
        with self.assertRaises(LookupError):
            manager.get(handle.run_id)
        await manager.close()

    @unittest.skipUnless(os.path.isdir("/proc"), "checks Linux process states")
    async def test_forced_cleanup_when_leader_exits_before_its_child(self):
        manager = RuntimeManager(
            self.root, mock_scenario="leader_exits", stop_grace=0.15, force_wait=2
        )
        other = RuntimeManager(self.root, mock_scenario="slow", stop_grace=0.1, force_wait=2)
        try:
            handle = manager.submit(RunRequest("test", self.root))
            second = other.submit(RunRequest("test", self.root))
            second_events = second.events()
            self.assertEqual((await asyncio.wait_for(anext(second_events), 5)).type, "started")
            events = handle.events()
            child_pid = None
            while child_pid is None:
                event = await asyncio.wait_for(anext(events), 5)
                text = event.data.get("text", "")
                if text.startswith("child-ready:"):
                    child_pid = int(text.split(":", 1)[1])
            self.assertEqual(os.getpgid(child_pid), handle._process.process.pid)
            handle.cancel()
            result = await asyncio.wait_for(handle.wait(), 5)
            self.assertEqual((result.status, result.error), ("cancelled", None))
            stat_path = Path("/proc") / str(child_pid) / "stat"
            if stat_path.exists():
                stat = stat_path.read_text()
                self.assertEqual(stat[stat.rfind(")") + 2:].split()[0], "Z")
            self.assertIsNone(second._process.process.returncode)
        finally:
            await manager.close()
            await other.close()

    @unittest.skipUnless(os.path.isdir("/proc"), "checks Linux process states")
    async def test_natural_leader_exit_cleans_surviving_child(self):
        child_code = (
            "import os,signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); "
            "print(os.getpid(),flush=True); time.sleep(60)"
        )
        parent_code = (
            "import subprocess,sys; "
            f"p=subprocess.Popen([sys.executable,'-c',{child_code!r}],stdout=subprocess.PIPE); "
            "print(p.stdout.readline().decode().strip(),flush=True)"
        )
        process = await LocalEnvironment().start(
            Launch(os.sys.executable, ("-c", parent_code), b"", self.root, dict(os.environ)),
            asyncio.Event(),
        )
        try:
            child_pid = int(await asyncio.wait_for(process.stdout.readline(), 5))
            self.assertEqual(await asyncio.wait_for(process.wait(), 5), 0)
            self.assertTrue(await process.cleanup())
            stat_path = Path("/proc") / str(child_pid) / "stat"
            if stat_path.exists():
                stat = stat_path.read_text()
                self.assertEqual(stat[stat.rfind(")") + 2:].split()[0], "Z")
        finally:
            if not process.process.reaped:
                await process.stop(0.1, 2)
            await process.input_task

    async def test_stream_setup_failure_reaps_started_child(self):
        loop = asyncio.get_running_loop()
        with patch.object(loop, "connect_write_pipe", side_effect=OSError("test pipe failure")):
            result = await self.manager.submit(RunRequest("test", self.root)).wait()
        self.assertEqual((result.status, result.error), ("failed", "start_failed"))
        self.assertTrue(result.resource_id.startswith("pid:"))
        with self.assertRaises(ProcessLookupError):
            os.kill(int(result.resource_id.removeprefix("pid:")), 0)

    async def test_lost_child_identity_is_never_signalled(self):
        process = LocalProcess(SimpleNamespace(pid=999999, returncode=None))
        with patch("app.runtime.local.os.waitid", side_effect=ChildProcessError), \
                patch("app.runtime.local.os.killpg") as killpg:
            self.assertFalse(await process.stop(0.1, 0.1))
            self.assertFalse(await process.cleanup())
            killpg.assert_not_called()
        await process.input_task

    async def test_identity_lost_during_grace_prevents_force_signal(self):
        process = LocalProcess(SimpleNamespace(pid=999999, returncode=None))
        with patch("app.runtime.local.os.waitid", side_effect=[None, ChildProcessError]), \
                patch("app.runtime.local.os.killpg") as killpg:
            self.assertFalse(await process.stop(0.01, 0.1))
            killpg.assert_called_once_with(999999, signal.SIGTERM)
        await process.input_task

    async def test_self_check_reports_adapter_capabilities(self):
        status = await self.manager.self_check()
        mock = status["adapters"]["mock"]["capabilities"]
        claude = status["adapters"]["claude"]
        self.assertEqual(mock["session_resume"], ["local"])
        self.assertFalse(mock["context_materials"])
        self.assertFalse(claude["protocol_verified"])
        self.assertEqual(claude["capabilities"]["usage"], "unverified_semantics")

    async def test_failure_and_timeout(self):
        manager = RuntimeManager(self.root, mock_scenario="failure")
        result = await manager.submit(RunRequest("test", self.root)).wait()
        self.assertEqual((result.status, result.error), ("failed", "process_failed"))
        await manager.close()
        manager = RuntimeManager(self.root, mock_scenario="slow", stop_grace=0.2, force_wait=1)
        result = await manager.submit(RunRequest("test", self.root, timeout=0.2)).wait()
        self.assertEqual(result.status, "timed_out")
        await manager.close()

    async def test_immediate_cancel_and_no_consumer(self):
        handle = self.manager.submit(RunRequest("test", self.root))
        handle.cancel()
        handle.cancel()
        result = await handle.wait()
        self.assertEqual(result.status, "cancelled")
        self.assertIsNone(result.started_at)
        events = [event async for event in handle.events()]
        self.assertEqual([event.type for event in events], ["finished"])

    async def test_invalid_requests_rejected_before_handle(self):
        with self.assertRaises(ValueError):
            self.manager.submit(RunRequest("test", self.root.parent))
        with self.assertRaises(ValueError):
            self.manager.submit(RunRequest("test", self.root, environment="docker"))
        with self.assertRaises(ValueError):
            self.manager.submit(RunRequest("test", self.root, model_id="unsupported"))
        with self.assertRaises(ValueError):
            self.manager.submit(RunRequest("test", self.root, session_id="unknown"))
        symlink = self.root / "link"
        symlink.symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.manager.submit(RunRequest("test", symlink))

    async def test_start_failure_and_protocol_size_limit(self):
        self.manager._environment = FailingEnvironment()
        with self.assertLogs("app.runtime.manager", level="INFO") as logs:
            handle = self.manager.submit(RunRequest("test", self.root))
            events = [event async for event in handle.events()]
        result = await handle.wait()
        self.assertEqual((result.status, result.error), ("failed", "start_failed"))
        self.assertEqual([event.type for event in events], ["error", "finished"])
        self.assertNotIn("test detail", "\n".join(logs.output))

        manager = RuntimeManager(self.root, mock_scenario="flood", record_limit=100)
        result = await asyncio.wait_for(manager.submit(RunRequest("test", self.root)).wait(), 10)
        self.assertEqual((result.status, result.error), ("failed", "protocol_error"))
        await manager.close()

    async def test_sensitive_cli_output_is_not_logged(self):
        manager = RuntimeManager(self.root, mock_scenario="stderr_secret")
        secret = "runtime-test-secret-only-123"
        with self.assertLogs("app.runtime.manager", level="INFO") as logs:
            result = await manager.submit(RunRequest(secret, self.root)).wait()
        self.assertEqual(result.status, "succeeded")
        self.assertNotIn(secret, "\n".join(logs.output))
        await manager.close()

    async def test_unknown_protocol_type_is_logged_without_raw_value(self):
        manager = RuntimeManager(self.root, mock_scenario="unknown")
        with self.assertLogs("app.runtime.manager", level="INFO") as logs:
            result = await manager.submit(RunRequest("test", self.root)).wait()
        self.assertEqual(result.status, "succeeded")
        self.assertIn("runtime_unknown_event", "\n".join(logs.output))
        self.assertNotIn("test-private-type-token", "\n".join(logs.output))
        await manager.close()

    async def test_fragmented_utf8_and_flood_without_consumer(self):
        manager = RuntimeManager(self.root, mock_scenario="fragmented")
        handle = manager.submit(RunRequest("test", self.root))
        events = [event async for event in handle.events()]
        self.assertIn("中文", [event.data.get("text") for event in events])
        self.assertEqual((await handle.wait()).status, "succeeded")
        await manager.close()

        for limit in (16 * 1024, 1024 * 1024):
            with self.subTest(event_limit=limit):
                manager = RuntimeManager(self.root, mock_scenario="flood", event_limit=limit)
                handle = manager.submit(RunRequest("test", self.root))
                self.assertEqual((await asyncio.wait_for(handle.wait(), 20)).status, "succeeded")
                self.assertLessEqual(handle._size, limit)
                events = [event async for event in handle.events()]
                self.assertTrue(any("截斷" in event.data.get("text", "") for event in events))
                self.assertEqual(sum(event.type == "finished" for event in events), 1)
                finished = next(event for event in events if event.type == "finished")
                self.assertIs(finished.data["result"], await handle.wait())
                self.assertEqual([event.sequence for event in events], list(range(1, len(events) + 1)))
                await manager.close()

    async def test_streams_preserve_individual_order(self):
        manager = RuntimeManager(self.root, mock_scenario="streams")
        handle = manager.submit(RunRequest("test", self.root))
        events = [event async for event in handle.events()]
        for stream in ("stdout", "stderr"):
            actual = [
                event.data["text"]
                for event in events
                if event.type == "output" and event.data.get("stream") == stream
                and event.data["text"].startswith(f"{stream}-")
            ]
            self.assertEqual(actual, [f"{stream}-{index}" for index in range(5)])
        self.assertEqual((await handle.wait()).status, "succeeded")
        await manager.close()

    async def test_output_limit_is_bytes_and_preserves_final_result(self):
        manager = RuntimeManager(self.root, mock_scenario="long", output_limit=64)
        handle = manager.submit(RunRequest("test", self.root))
        events = [event async for event in handle.events()]
        outputs = [event.data["text"] for event in events if event.type == "output"]
        self.assertTrue(any("truncated" in text for text in outputs))
        self.assertTrue(all(len(text.encode("utf-8")) <= 64 for text in outputs))
        self.assertEqual((await handle.wait()).status, "succeeded")
        await manager.close()

    async def test_disconnect_and_finish_cancel_races(self):
        handle = self.manager.submit(RunRequest("test", self.root))
        events = handle.events()
        self.assertEqual((await anext(events)).type, "started")
        await events.aclose()
        self.assertEqual((await handle.wait()).status, "succeeded")
        with self.assertRaises(RuntimeError):
            await anext(handle.events())

        process = ControlledProcess()
        environment = ControlledEnvironment(process)
        self.manager._environment = environment
        handle = self.manager.submit(RunRequest("test", self.root))
        await environment.entered.wait()
        environment.proceed.set()
        await asyncio.sleep(0)
        process.finish()
        handle.cancel()
        self.assertEqual((await handle.wait()).status, "succeeded")

        process = ControlledProcess()
        environment = ControlledEnvironment(process)
        self.manager._environment = environment
        handle = self.manager.submit(RunRequest("test", self.root))
        await environment.entered.wait()
        environment.proceed.set()
        await asyncio.sleep(0)
        handle.cancel()
        process.finish()
        self.assertEqual((await handle.wait()).status, "cancelled")
        events = [event async for event in handle.events()]
        self.assertEqual(sum(event.type == "finished" for event in events), 1)

    async def test_cancellation_during_startup_and_unconfirmed_cleanup(self):
        process = ControlledProcess()
        environment = ControlledEnvironment(process)
        self.manager._environment = environment
        handle = self.manager.submit(RunRequest("test", self.root))
        await environment.entered.wait()
        handle.cancel()
        environment.proceed.set()
        result = await asyncio.wait_for(handle.wait(), 2)
        self.assertEqual((result.status, result.exit_code), ("cancelled", -15))
        events = [event async for event in handle.events()]
        self.assertEqual(sum(event.type == "finished" for event in events), 1)

        process = ControlledProcess(cleanup_success=False)
        environment = ControlledEnvironment(process)
        self.manager._environment = environment
        handle = self.manager.submit(RunRequest("test", self.root))
        await environment.entered.wait()
        environment.proceed.set()
        await asyncio.sleep(0)
        handle.cancel()
        with self.assertLogs("app.runtime.manager", level="ERROR") as logs:
            result = await asyncio.wait_for(handle.wait(), 2)
        self.assertEqual((result.status, result.error), ("failed", "cleanup_unconfirmed"))
        self.assertEqual(result.resource_id, "test-process")
        self.assertTrue(any(record.resource_id == "test-process" for record in logs.records))
        with self.assertRaises(RuntimeError):
            self.manager.release(handle.run_id)
        self.assertEqual(await self.manager.close(), ["test-process"])
        process.cleanup_success = True
        self.assertTrue(await self.manager.retry_cleanup(handle.run_id))
        self.assertEqual(await self.manager.close(), [])
        self.manager.release(handle.run_id)

@unittest.skipUnless(os.environ.get("SUPERAGENT_TEST_DOCKER_IMAGE"), "Docker integration is opt-in")
class DockerRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.manager = RuntimeManager(
            self.root,
            docker_image=os.environ["SUPERAGENT_TEST_DOCKER_IMAGE"],
            stop_grace=1,
            force_wait=3,
        )

    async def asyncTearDown(self):
        await self.manager.close()
        self.directory.cleanup()

    async def test_success_failure_and_session_rejection(self):
        handle = self.manager.submit(RunRequest("test", self.root, environment="docker"))
        result = await handle.wait()
        self.assertEqual((result.status, result.error), ("succeeded", None))
        container_id = result.resource_id.removeprefix("container:")
        inspect = subprocess.run(
            ["docker", "inspect", container_id], capture_output=True, check=False
        )
        self.assertNotEqual(inspect.returncode, 0)
        with self.assertRaises(ValueError):
            self.manager.submit(
                RunRequest("test", self.root, environment="docker", session_id="mock-session-test")
            )
        failure = RuntimeManager(
            self.root, docker_image=os.environ["SUPERAGENT_TEST_DOCKER_IMAGE"], mock_scenario="failure"
        )
        result = await failure.submit(RunRequest("test", self.root, environment="docker")).wait()
        self.assertEqual((result.status, result.error), ("failed", "process_failed"))
        await failure.close()

    async def test_unavailable_image_does_not_fall_back(self):
        manager = RuntimeManager(self.root, docker_image="superagent-missing-runtime-test:unavailable")
        status = await manager.self_check()
        self.assertTrue(status["environments"]["docker"]["engine_available"])
        self.assertFalse(status["environments"]["docker"]["image_available"])
        handle = manager.submit(RunRequest("test", self.root, environment="docker"))
        events = [event async for event in handle.events()]
        result = await handle.wait()
        self.assertEqual((result.status, result.error), ("failed", "start_failed"))
        self.assertEqual([event.type for event in events], ["error", "finished"])
        await manager.close()

    async def test_cancel_container_configuration_and_cleanup(self):
        manager = RuntimeManager(
            self.root,
            docker_image=os.environ["SUPERAGENT_TEST_DOCKER_IMAGE"],
            mock_scenario="slow",
            stop_grace=1,
            force_wait=3,
        )
        handle = manager.submit(RunRequest("test", self.root, environment="docker"))
        events = handle.events()
        self.assertEqual((await anext(events)).type, "started")
        container_id = handle._process.container_id
        info = json.loads(subprocess.check_output(["docker", "inspect", container_id]))[0]
        self.assertEqual(info["HostConfig"]["NetworkMode"], "none")
        self.assertFalse(info["HostConfig"]["Privileged"])
        self.assertTrue(info["HostConfig"]["ReadonlyRootfs"])
        self.assertEqual(info["HostConfig"]["Memory"], 256 * 1024 * 1024)
        self.assertEqual(info["HostConfig"]["PidsLimit"], 64)
        self.assertIn("ALL", info["HostConfig"]["CapDrop"])
        self.assertNotEqual(info["Config"]["User"].split(":")[0], "0")
        self.assertEqual(info["Config"]["WorkingDir"], "/workspace")
        self.assertTrue(any(mount["Destination"] == "/workspace" for mount in info["Mounts"]))
        handle.cancel()
        result = await handle.wait()
        self.assertEqual((result.status, result.error), ("cancelled", None))
        self.assertNotEqual(
            subprocess.run(["docker", "inspect", container_id], capture_output=True).returncode, 0
        )
        await manager.close()

    async def test_docker_timeout(self):
        manager = RuntimeManager(
            self.root,
            docker_image=os.environ["SUPERAGENT_TEST_DOCKER_IMAGE"],
            mock_scenario="slow",
            stop_grace=1,
            force_wait=3,
        )
        handle = manager.submit(RunRequest("test", self.root, environment="docker", timeout=8))
        self.assertEqual((await anext(handle.events())).type, "started")
        result = await asyncio.wait_for(handle.wait(), 20)
        self.assertEqual((result.status, result.error), ("timed_out", None))
        container_id = result.resource_id.removeprefix("container:")
        self.assertNotEqual(
            subprocess.run(["docker", "inspect", container_id], capture_output=True).returncode, 0
        )
        await manager.close()


class ClaudeParserTests(unittest.TestCase):
    def test_tool_restrictions_and_budget_are_server_controlled_arguments(self):
        adapter = ClaudeAdapter(os.sys.executable, tools_enabled=False, max_budget_usd=0.05)
        _, arguments = adapter.launch(RunRequest("test", Path(".")))
        self.assertEqual(arguments[arguments.index("--tools") + 1], "")
        self.assertEqual(arguments[arguments.index("--permission-prompts") + 1], "none")
        self.assertEqual(arguments[arguments.index("--max-budget-usd") + 1], "0.05")
        self.assertIn("--strict-mcp-config", arguments)
        self.assertNotIn("--dangerously-skip-permissions", arguments)
        for budget in (0, -1, float("inf"), float("nan")):
            with self.subTest(budget=budget), self.assertRaises(ValueError):
                ClaudeAdapter(os.sys.executable, max_budget_usd=budget)

    def test_deepseek_context_suffix_is_passed_as_one_model_argument(self):
        adapter = ClaudeAdapter(os.sys.executable)
        _, arguments = adapter.launch(RunRequest("test", Path("."), model_id="deepseek-flash[1m]"))
        self.assertEqual(arguments[arguments.index("--model") + 1], "deepseek-flash[1m]")
        for model in ("deepseek-flash;echo", "deepseek-flash[1m] --tools Bash", "--model"):
            with self.subTest(model=model), self.assertRaises(ValueError):
                adapter.launch(RunRequest("test", Path("."), model_id=model))

    def test_real_cli_fixture_preserves_stream_and_terminal_usage(self):
        fixture = Path(__file__).parent / "fixtures" / "claude-2.1.332-deepseek.jsonl"
        adapter = ClaudeAdapter("claude")
        output = []
        for line in fixture.read_text(encoding="utf-8").splitlines():
            output.extend(adapter.parse(json.loads(line)))
        self.assertEqual([data["text"] for kind, data in output if kind == "output"], ["MAP", "LE"])
        self.assertEqual(adapter.text, "MAPLE")
        self.assertEqual(adapter.session_id, "redacted-session")
        self.assertTrue(adapter.has_result)
        self.assertFalse(adapter.is_error)
        self.assertEqual(adapter.usage["input_tokens"], 64)
        self.assertEqual(adapter.usage["output_tokens"], 30)
        self.assertEqual(adapter.usage["cost_usd"], 0.00107)

    def test_versioned_sdk_mock_examples(self):
        fixture = Path(__file__).parent / "fixtures" / "claude-sdk-0.2.188.jsonl"
        assistant, success, budget_error = [
            json.loads(line) for line in fixture.read_text(encoding="utf-8").splitlines()
        ]
        adapter = ClaudeAdapter("claude")
        self.assertEqual(adapter.parse(assistant), [("output", {"text": "example response"})])
        adapter.parse(success)
        self.assertTrue(adapter.has_result)
        self.assertFalse(adapter.is_error)
        self.assertIsNone(adapter.text)
        self.assertEqual(adapter.usage["cost_usd"], 0.001)
        adapter = ClaudeAdapter("claude")
        adapter.parse(budget_error)
        self.assertTrue(adapter.is_error)
        self.assertEqual(adapter.usage["input_tokens"], 100)
        self.assertEqual(adapter.usage["output_tokens"], 50)

    def test_synthetic_records_do_not_claim_protocol_compatibility(self):
        adapter = ClaudeAdapter("claude")
        adapter.parse({"type": "system", "subtype": "init", "session_id": "test-session"})
        self.assertEqual(adapter.session_id, "test-session")
        self.assertEqual(adapter.parse({"type": "unknown-test-type"}), [])
        output = adapter.parse({
            "type": "stream_event",
            "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "test"}},
        })
        self.assertEqual(output, [("output", {"text": "test"})])
        adapter.parse({"type": "result", "subtype": "error_during_execution", "result": "failure", "is_error": True})
        self.assertTrue(adapter.is_error)
        self.assertIsNone(adapter.usage)
        with self.assertRaises(ProtocolError):
            adapter.parse({"type": "result", "is_error": False})

    def test_optional_result_and_error_subtype_follow_sdk_message_shape(self):
        adapter = ClaudeAdapter("claude")
        adapter.parse({"type": "result", "subtype": "success", "is_error": False})
        self.assertTrue(adapter.has_result)
        self.assertIsNone(adapter.text)
        self.assertFalse(adapter.is_error)
        adapter = ClaudeAdapter("claude")
        adapter.parse({"type": "result", "subtype": "error_max_budget_usd", "is_error": False})
        self.assertTrue(adapter.is_error)
        adapter = ClaudeAdapter("claude")
        adapter.parse({"type": "result", "subtype": "success", "is_error": True})
        self.assertTrue(adapter.is_error)

    def test_partial_deduplication_is_scoped_to_one_assistant_message(self):
        adapter = ClaudeAdapter("claude")
        adapter.parse({
            "type": "stream_event",
            "event": {"type": "content_block_delta", "delta": {"type": "text_delta", "text": "first"}},
        })
        first = {"type": "assistant", "message": {"content": [{"type": "text", "text": "first"}]}}
        second = {"type": "assistant", "message": {"content": [{"type": "text", "text": "second"}]}}
        self.assertEqual(adapter.parse(first), [])
        self.assertEqual(adapter.parse(second), [("output", {"text": "second"})])

    def test_usage_uses_only_terminal_record_without_double_counting(self):
        adapter = ClaudeAdapter("claude")
        adapter.parse({
            "type": "assistant",
            "message": {"content": [], "usage": {"input_tokens": 10, "output_tokens": 5}},
        })
        self.assertIsNone(adapter.usage)
        adapter.parse({
            "type": "result", "subtype": "success", "is_error": False,
            "usage": {"input_tokens": 10, "output_tokens": 5},
        })
        self.assertEqual((adapter.usage["input_tokens"], adapter.usage["output_tokens"]), (10, 5))


class FragmentedProtocolStream:
    def __init__(self, payload):
        self.payload = payload
        self.offset = 0

    async def read(self, size):
        chunk = self.payload[self.offset:self.offset + 1]
        self.offset += len(chunk)
        return chunk


class ClaudeRuntimeProtocolTests(unittest.IsolatedAsyncioTestCase):
    async def test_result_uses_record_limit_not_display_buffer_limit(self):
        with tempfile.TemporaryDirectory() as directory:
            process = ControlledProcess()
            payload = json.dumps({"type": "result", "text": "x" * 5000}).encode() + b"\n"
            process.stdout.feed_data(payload)
            process.stdout.feed_eof()
            process.stderr.feed_eof()
            process.returncode = 0
            process._exit.set()
            environment = ControlledEnvironment(process)
            environment.proceed.set()
            manager = RuntimeManager(Path(directory), event_limit=2048, record_limit=8192)
            manager._environment = environment
            try:
                result = await manager.submit(RunRequest("test", manager.root)).wait()
                self.assertEqual(result.status, "succeeded")
                self.assertEqual(len(result.text), 5000)
            finally:
                await manager.close()

    async def test_real_protocol_fragmentation_and_failure_variants(self):
        fixture = Path(__file__).parent / "fixtures" / "claude-2.1.332-deepseek.jsonl"
        records = [json.loads(line) for line in fixture.read_text(encoding="utf-8").splitlines()]
        with tempfile.TemporaryDirectory() as directory:
            for variant in ("success", "error", "missing_result"):
                with self.subTest(variant=variant):
                    data = [*records[:-1], {**records[-1]}]
                    data.insert(1, {"type": "unknown-protocol-test"})
                    data[3] = {
                        "type": "assistant",
                        "message": {"content": [{"type": "text", "text": "中文"}]},
                    }
                    if variant == "error":
                        data[-1]["is_error"] = True
                    elif variant == "missing_result":
                        data.pop()
                    payload = "\n".join(json.dumps(record, ensure_ascii=False) for record in data).encode()
                    process = ControlledProcess()
                    process.stdout = FragmentedProtocolStream(payload)
                    process.stderr.feed_eof()
                    process.returncode = 0
                    process._exit.set()
                    environment = ControlledEnvironment(process)
                    environment.proceed.set()
                    manager = RuntimeManager(Path(directory), claude_executable=os.sys.executable)
                    manager._environment = environment
                    try:
                        handle = manager.submit(RunRequest("test", manager.root, adapter="claude"))
                        events = [event async for event in handle.events()]
                        result = await handle.wait()
                        expected = {
                            "success": ("succeeded", None),
                            "error": ("failed", "adapter_error"),
                            "missing_result": ("failed", "missing_result"),
                        }
                        self.assertEqual((result.status, result.error), expected[variant])
                        self.assertEqual(
                            [event.data["text"] for event in events if event.type == "output"],
                            ["中文", "MAP", "LE"],
                        )
                        self.assertEqual(sum(event.type == "finished" for event in events), 1)
                    finally:
                        await manager.close()
