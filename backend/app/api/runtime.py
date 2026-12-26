import json
import logging
import secrets
from dataclasses import asdict
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.api.responses import ApiResponse
from app.runtime.contracts import RunRequest, RunResult
from app.runtime.manager import RunHandle, RuntimeManager

router = APIRouter(prefix="/api/v1/runtime", tags=["runtime"])
bearer = HTTPBearer(auto_error=False)
logger = logging.getLogger(__name__)


class SubmitRun(BaseModel):
    model_config = ConfigDict(extra="forbid")

    goal: str = Field(min_length=1, max_length=1024 * 1024)

    @field_validator("goal")
    @classmethod
    def valid_goal(cls, value: str) -> str:
        if not value.strip() or len(value.encode("utf-8")) > 1024 * 1024:
            raise ValueError("goal must be nonempty and no larger than 1 MiB")
        return value


def _manager(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> RuntimeManager:
    manager = request.app.state.runtime_manager
    if manager is None:
        raise HTTPException(status_code=404)
    token = request.app.state.runtime_settings.runtime_api_token
    if (
        credentials is None
        or token is None
        or not secrets.compare_digest(
            credentials.credentials.encode("utf-8"),
            token.get_secret_value().encode("utf-8"),
        )
    ):
        raise HTTPException(status_code=401, headers={"WWW-Authenticate": "Bearer"})
    return manager


def _handle(manager: RuntimeManager, run_id: UUID) -> RunHandle:
    try:
        return manager.get(str(run_id))
    except LookupError as exc:
        raise HTTPException(status_code=404) from exc


def _result(result: RunResult | None) -> dict | None:
    if result is None:
        return None
    return {
        "status": result.status,
        "started_at": result.started_at,
        "ended_at": result.ended_at,
        "exit_code": result.exit_code,
        "exit_code_reason": result.exit_code_reason,
        "text": result.text,
        "usage": result.usage,
        "error": result.error,
    }


@router.post("/runs", status_code=202)
async def submit(
    payload: SubmitRun,
    request: Request,
    manager: Annotated[RuntimeManager, Depends(_manager)],
) -> ApiResponse[dict]:
    try:
        settings = request.app.state.runtime_settings
        handle = manager.submit(RunRequest(
            goal=payload.goal,
            workspace=manager.root,
            adapter=settings.runtime_api_adapter,
            environment=settings.runtime_api_environment,
            request_id=request.state.request_id,
        ))
    except (ValueError, RuntimeError) as exc:
        logger.warning(
            "runtime_submit_rejected",
            extra={"request_id": request.state.request_id, "error_type": type(exc).__name__},
        )
        raise HTTPException(status_code=503) from exc
    return ApiResponse(data={"run_id": handle.run_id, "state": handle.state}, request_id=request.state.request_id)


@router.get("/runs/{run_id}")
async def status(
    run_id: UUID,
    request: Request,
    manager: Annotated[RuntimeManager, Depends(_manager)],
) -> ApiResponse[dict]:
    handle = _handle(manager, run_id)
    return ApiResponse(
        data={"run_id": handle.run_id, "state": handle.state, "result": _result(handle.result_nowait())},
        request_id=request.state.request_id,
    )


@router.post("/runs/{run_id}/cancel")
async def cancel(
    run_id: UUID,
    request: Request,
    manager: Annotated[RuntimeManager, Depends(_manager)],
) -> ApiResponse[dict]:
    handle = _handle(manager, run_id)
    accepted = handle.result_nowait() is None
    handle.cancel()
    return ApiResponse(
        data={"run_id": handle.run_id, "accepted": accepted, "state": handle.state},
        request_id=request.state.request_id,
    )


@router.get("/runs/{run_id}/events")
async def events(
    run_id: UUID,
    manager: Annotated[RuntimeManager, Depends(_manager)],
    last_event_id: Annotated[str | None, Header()] = None,
) -> StreamingResponse:
    if last_event_id is not None:
        raise HTTPException(status_code=400)
    handle = _handle(manager, run_id)
    try:
        stream = handle.events()
    except RuntimeError as exc:
        raise HTTPException(status_code=409) from exc

    async def generate():
        async for event in stream:
            data = asdict(event)
            if event.type == "finished":
                data["data"]["result"] = _result(event.data["result"])
            encoded = json.dumps(jsonable_encoder(data), ensure_ascii=False)
            yield f"event: {event.type}\nid: {event.sequence}\ndata: {encoded}\n\n"

    return StreamingResponse(
        generate(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
