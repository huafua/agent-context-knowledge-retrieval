import os

from app.core.settings import Settings

from .manager import RuntimeManager


def create_runtime(settings: Settings) -> RuntimeManager:
    environment = {
        key: os.environ[key]
        for key in settings.runtime_claude_env_allowlist
        if key in os.environ
    }
    return RuntimeManager(
        settings.runtime_workspace_root,
        event_limit=settings.runtime_event_limit,
        record_limit=settings.runtime_record_limit,
        output_limit=settings.runtime_output_limit,
        default_timeout=settings.runtime_timeout,
        docker_image=settings.runtime_docker_image,
        claude_executable=settings.runtime_claude_executable,
        claude_environment=environment,
        claude_tools_enabled=settings.runtime_claude_tools_enabled,
        claude_max_budget_usd=settings.runtime_claude_max_budget_usd,
    )
