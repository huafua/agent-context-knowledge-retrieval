import math
import re
import shutil
import sys
from pathlib import Path

from .contracts import RunRequest


class ProtocolError(ValueError):
    pass


class MockAdapter:
    known_types = frozenset({"output", "result", "usage"})

    def __init__(self, scenario: str, docker: bool):
        self.scenario = scenario
        self.docker = docker
        self.text = None
        self.session_id = None
        self.usage = None
        self.is_error = False
        self.has_result = False

    def launch(self, request: RunRequest) -> tuple[str, tuple[str, ...]]:
        if request.model_id or request.context_materials:
            raise ValueError("mock adapter does not support model or context configuration")
        if request.session_id is not None and request.session_id != "mock-session-test":
            raise ValueError("unknown mock test session")
        script = "/opt/superagent/mock_cli.py" if self.docker else str(Path(__file__).with_name("mock_cli.py"))
        executable = "/usr/local/bin/python" if self.docker else sys.executable
        arguments = [script, "--scenario", self.scenario]
        if request.session_id:
            arguments.extend(("--resume", request.session_id))
        return executable, tuple(arguments)

    def parse(self, record: dict) -> list[tuple[str, dict]]:
        kind = record.get("type")
        if kind == "output" and isinstance(record.get("text"), str):
            return [("output", {"text": record["text"]})]
        if kind == "result" and isinstance(record.get("text"), str):
            self.text = record["text"]
            self.session_id = record.get("session_id")
            self.has_result = True
            return []
        if kind == "usage":
            self.usage = {
                "input_tokens": record.get("input_tokens"),
                "output_tokens": record.get("output_tokens"),
                "cache_read_tokens": None,
                "cache_creation_tokens": None,
                "cost_usd": None,
                "source": "mock_test_data",
            }
            return [("usage", self.usage)]
        if kind in {"output", "result"}:
            raise ProtocolError("invalid mock record")
        return []


class ClaudeAdapter:
    """Best-effort stream parser; version compatibility requires external validation."""

    known_types = frozenset({"system", "assistant", "stream_event", "result"})

    def __init__(
        self, executable: str, *, tools_enabled: bool = True, max_budget_usd: float | None = None
    ):
        if max_budget_usd is not None and (
            not math.isfinite(max_budget_usd) or max_budget_usd <= 0
        ):
            raise ValueError("Claude budget must be positive and finite")
        self.executable = executable
        self.tools_enabled = tools_enabled
        self.max_budget_usd = max_budget_usd
        self.text = None
        self.session_id = None
        self.usage = None
        self.is_error = False
        self.has_result = False
        self._partial = False

    def launch(self, request: RunRequest) -> tuple[str, tuple[str, ...]]:
        executable = shutil.which(self.executable)
        if executable is None:
            raise ValueError("configured Claude CLI executable is unavailable")
        if request.context_materials:
            raise ValueError("Claude context injection has not been validated")
        args = ["--print", "--verbose", "--output-format", "stream-json", "--include-partial-messages"]
        if not self.tools_enabled:
            args.extend((
                "--bare", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
                "--no-chrome", "--permission-prompts", "none",
            ))
        if self.max_budget_usd is not None:
            args.extend(("--max-budget-usd", str(self.max_budget_usd)))
        if request.model_id:
            if len(request.model_id) > 128 or not re.fullmatch(
                r"[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[[1-9][0-9]*[km]\])?", request.model_id
            ):
                raise ValueError("invalid model identifier")
            args.extend(("--model", request.model_id))
        if request.session_id:
            if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", request.session_id):
                raise ValueError("invalid session reference")
            args.extend(("--resume", request.session_id))
        return executable, tuple(args)

    def parse(self, record: dict) -> list[tuple[str, dict]]:
        kind = record.get("type")
        if kind == "system" and record.get("subtype") == "init":
            session = record.get("session_id")
            if isinstance(session, str):
                self.session_id = session
        elif kind == "stream_event":
            event = record.get("event")
            if isinstance(event, dict) and event.get("type") == "content_block_delta":
                delta = event.get("delta")
                if isinstance(delta, dict) and delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    self._partial = True
                    return [("output", {"text": delta["text"]})]
        elif kind == "assistant":
            if self._partial:
                self._partial = False
                return []
            message = record.get("message")
            if isinstance(message, dict) and isinstance(message.get("content"), list):
                return [
                    ("output", {"text": part["text"]})
                    for part in message["content"]
                    if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)
                ]
        elif kind == "result":
            subtype = record.get("subtype")
            text = record.get("result")
            if (
                not isinstance(subtype, str)
                or not isinstance(record.get("is_error"), bool)
                or (text is not None and not isinstance(text, str))
            ):
                raise ProtocolError("result is missing required fields")
            self.text = text
            self.is_error = record["is_error"] or subtype != "success"
            self.has_result = True
            if isinstance(record.get("session_id"), str):
                self.session_id = record["session_id"]
            raw_usage = record.get("usage")
            cost = record.get("total_cost_usd")
            if isinstance(raw_usage, dict) or isinstance(cost, (int, float)):
                raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
                self.usage = {
                    "input_tokens": raw_usage.get("input_tokens"),
                    "output_tokens": raw_usage.get("output_tokens"),
                    "cache_read_tokens": raw_usage.get("cache_read_input_tokens"),
                    "cache_creation_tokens": raw_usage.get("cache_creation_input_tokens"),
                    "cost_usd": cost,
                    "source": "claude_result_unverified_semantics",
                }
                return [("usage", self.usage)]
        return []
