from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy import URL

PROJECT_ROOT = Path(__file__).resolve().parents[3]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=PROJECT_ROOT / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    db_host: str = "127.0.0.1"
    db_port: int = Field(default=3307, ge=1, le=65535)
    db_name: str = "superagent"
    db_user: str = "superagent"
    db_password: str = "local-dev-password"
    log_level: str = "INFO"
    runtime_workspace_root: Path = PROJECT_ROOT / "workspaces"
    runtime_timeout: float = Field(default=120, gt=0, allow_inf_nan=False)
    runtime_event_limit: int = Field(default=1024 * 1024, ge=2048)
    runtime_record_limit: int = Field(default=4 * 1024 * 1024, gt=0)
    runtime_output_limit: int = Field(default=64 * 1024, ge=32)
    runtime_docker_image: str | None = None
    runtime_claude_executable: str | None = None
    runtime_claude_env_allowlist: list[str] = Field(default_factory=list)
    runtime_claude_tools_enabled: bool = True
    runtime_claude_max_budget_usd: float | None = Field(default=None, gt=0, allow_inf_nan=False)
    runtime_api_enabled: bool = False
    runtime_api_token: SecretStr | None = None
    runtime_api_adapter: Literal["mock", "claude"] = "mock"
    runtime_api_environment: Literal["local", "docker"] = "local"
    chat_enabled: bool = False
    chat_owner_id: str = Field(default="local-developer", min_length=1, max_length=128)
    chat_agent_id: str = Field(default="superagent", min_length=1, max_length=128)
    chat_adapter: Literal["mock", "claude"] = "mock"
    chat_environment: Literal["local", "docker"] = "local"
    chat_model_id: str | None = Field(default=None, max_length=128)
    chat_message_limit: int = Field(default=32 * 1024, gt=0)
    chat_reply_limit: int = Field(default=1024 * 1024, gt=0)
    chat_queue_events: int = Field(default=128, gt=0)
    chat_queue_bytes: int = Field(default=1024 * 1024, ge=2048)
    chat_admin_token: SecretStr | None = None

    @property
    def database_url(self) -> URL:
        return URL.create(
            drivername="mysql+pymysql",
            username=self.db_user,
            password=self.db_password,
            host=self.db_host,
            port=self.db_port,
            database=self.db_name,
            query={"charset": "utf8mb4"},
        )

    @property
    def database_connect_args(self) -> dict[str, int]:
        return {
            "connect_timeout": 3,
            "read_timeout": 3,
            "write_timeout": 3,
        }


settings = Settings()
