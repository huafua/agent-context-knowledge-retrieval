import asyncio
import logging
import secrets
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict
from sqlalchemy.exc import SQLAlchemyError

from app.api.responses import ApiResponse
from app.chat.repository import ChatNotFound, ChatOccupied
from app.chat.service import ChatService

router = APIRouter(prefix="/api/v1/chat", tags=["chat"])
logger = logging.getLogger(__name__)
bearer = HTTPBearer(auto_error=False)


class SendMessage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    content: str


class EmptyBody(BaseModel):
    model_config = ConfigDict(extra="forbid")


async def chat_service(request: Request) -> ChatService:
    service = request.app.state.chat_service
    if service is None:
        raise HTTPException(status_code=404)
    host = request.headers.get("host", "")
    try:
        parsed_host = urlsplit("//" + host)
        hostname = parsed_host.hostname
    except ValueError as exc:
        raise HTTPException(status_code=403) from exc
    if (
        hostname not in {"localhost", "127.0.0.1", "::1"}
        or parsed_host.username is not None
        or parsed_host.password is not None
        or parsed_host.path
        or parsed_host.query
        or parsed_host.fragment
    ):
        raise HTTPException(status_code=403)
    origin = request.headers.get("origin")
    if origin is not None and origin.lower() != f"http://{host}".lower():
        raise HTTPException(status_code=403)
    if request.method == "POST":
        content_type = request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if content_type != "application/json":
            raise HTTPException(status_code=415)
    if not request.app.state.chat_recovered:
        async with request.app.state.chat_recovery_lock:
            if not request.app.state.chat_recovered:
                try:
                    await asyncio.to_thread(service.repository.recover_interrupted)
                except SQLAlchemyError as exc:
                    logger.error("chat_recovery_failed", extra={"error_type": type(exc).__name__})
                    raise HTTPException(status_code=503) from exc
                request.app.state.chat_recovered = True
    return service


Service = Annotated[ChatService, Depends(chat_service)]


@router.post("/sessions", status_code=201)
async def create_session(body: EmptyBody, request: Request, service: Service) -> ApiResponse[dict]:
    try:
        result = await asyncio.to_thread(service.repository.create_session)
    except (SQLAlchemyError, OSError) as exc:
        logger.error("chat_create_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    return ApiResponse(data=result, request_id=request.state.request_id)


@router.get("/sessions")
async def list_sessions(request: Request, service: Service) -> ApiResponse[dict]:
    try:
        sessions = await asyncio.to_thread(service.repository.list_sessions)
    except SQLAlchemyError as exc:
        logger.error("chat_list_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    for session in sessions:
        if session["session_id"] in service.save_failed:
            session["status"] = "save_failed"
            session["error"] = "save_failed"
    return ApiResponse(data={"sessions": sessions}, request_id=request.state.request_id)


@router.get("/sessions/{session_id}/messages")
async def messages(session_id: UUID, request: Request, service: Service) -> ApiResponse[dict]:
    try:
        data = await asyncio.to_thread(service.repository.messages, str(session_id))
    except ChatNotFound as exc:
        raise HTTPException(status_code=404) from exc
    except SQLAlchemyError as exc:
        logger.error("chat_history_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    if str(session_id) in service.save_failed:
        data["status"] = "save_failed"
        data["error"] = "save_failed"
    return ApiResponse(data=data, request_id=request.state.request_id)


@router.post("/sessions/{session_id}/retry-cleanup")
async def retry_cleanup(
    session_id: UUID,
    body: EmptyBody,
    request: Request,
    service: Service,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
) -> ApiResponse[dict]:
    token = request.app.state.runtime_settings.chat_admin_token
    if token is None or len(token.get_secret_value().encode("utf-8")) < 32:
        raise HTTPException(status_code=404)
    if credentials is None or not secrets.compare_digest(
        credentials.credentials.encode("utf-8"), token.get_secret_value().encode("utf-8")
    ):
        raise HTTPException(status_code=401, headers={"WWW-Authenticate": "Bearer"})
    try:
        data = await service.retry_cleanup(str(session_id))
    except ChatNotFound as exc:
        raise HTTPException(status_code=404) from exc
    except ChatOccupied as exc:
        raise HTTPException(status_code=409) from exc
    except SQLAlchemyError as exc:
        logger.error("chat_cleanup_retry_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    return ApiResponse(data=data, request_id=request.state.request_id)


@router.post("/sessions/{session_id}/messages")
async def send(
    session_id: UUID, body: SendMessage, request: Request, service: Service,
) -> StreamingResponse:
    try:
        channel = await service.send(str(session_id), body.content, request.state.request_id)
    except ChatNotFound as exc:
        raise HTTPException(status_code=404) from exc
    except ChatOccupied as exc:
        raise HTTPException(status_code=409) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422) from exc
    except SQLAlchemyError as exc:
        logger.error("chat_submit_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    return StreamingResponse(
        channel.stream(), media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/sessions/{session_id}/stop")
async def stop(
    session_id: UUID, body: EmptyBody, request: Request, service: Service,
) -> ApiResponse[dict]:
    try:
        history = await asyncio.to_thread(service.repository.messages, str(session_id))
    except ChatNotFound as exc:
        raise HTTPException(status_code=404) from exc
    except SQLAlchemyError as exc:
        logger.error("chat_stop_failed", extra={"error_type": type(exc).__name__})
        raise HTTPException(status_code=503) from exc
    data = service.stop(str(session_id))
    if data["run_id"] is None:
        data["status"] = "save_failed" if str(session_id) in service.save_failed else history["status"]
    return ApiResponse(data=data, request_id=request.state.request_id)
