import logging

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import SQLAlchemyError

from app.api.responses import ApiResponse
from app.db.session import get_engine

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/health", tags=["health"])


@router.get("/live", response_model=ApiResponse[dict[str, str]])
def live(request: Request) -> ApiResponse[dict[str, str]]:
    return ApiResponse(
        data={"status": "alive"},
        request_id=request.state.request_id,
    )


@router.get("/ready", response_model=ApiResponse[dict[str, str]])
def ready(
    request: Request,
    engine: Engine = Depends(get_engine),
) -> ApiResponse[dict[str, str]] | JSONResponse:
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))
    except SQLAlchemyError as exc:
        logger.warning(
            "database_readiness_failed",
            extra={
                "request_id": request.state.request_id,
                "error_type": type(exc).__name__,
            },
        )
        response = ApiResponse(
            code="DEPENDENCY_UNAVAILABLE",
            message="A required service is unavailable",
            data={"status": "not_ready", "database": "down"},
            request_id=request.state.request_id,
        )
        return JSONResponse(status_code=503, content=response.model_dump())

    return ApiResponse(
        data={"status": "ready", "database": "up"},
        request_id=request.state.request_id,
    )
