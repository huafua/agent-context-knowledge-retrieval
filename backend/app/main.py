import logging
from contextlib import asynccontextmanager
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api.health import router as health_router
from app.api.runtime import router as runtime_router
from app.core.logging import configure_logging
from app.core.middleware import request_logging_middleware
from app.core.settings import settings
from app.runtime.factory import create_runtime

configure_logging(settings.log_level)
logger = logging.getLogger(__name__)


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(application: FastAPI):
        manager = None
        application.state.runtime_manager = None
        application.state.runtime_settings = settings
        if settings.runtime_api_enabled:
            token = settings.runtime_api_token
            if token is None or len(token.get_secret_value().encode("utf-8")) < 32:
                raise RuntimeError("Runtime API requires a token of at least 32 bytes")
            manager = create_runtime(settings)
            application.state.runtime_manager = manager
        try:
            yield
        finally:
            if manager is not None:
                for resource_id in await manager.close():
                    logger.error("runtime_shutdown_cleanup_unconfirmed", extra={"resource_id": resource_id})

    app = FastAPI(
        title="SuperAgent API",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.middleware("http")(request_logging_middleware)
    app.include_router(health_router)
    app.include_router(runtime_router)

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(
        request: Request,
        _: RequestValidationError,
    ) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid4()))
        return JSONResponse(
            status_code=422,
            headers={"X-Request-ID": request_id},
            content={
                "code": "VALIDATION_ERROR",
                "message": "Request validation failed",
                "data": {},
                "request_id": request_id,
            },
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(
        request: Request,
        exc: StarletteHTTPException,
    ) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid4()))
        if exc.status_code == 404:
            code = "NOT_FOUND"
            message = "Resource not found"
        else:
            code = "HTTP_ERROR"
            message = "Request could not be completed"
        return JSONResponse(
            status_code=exc.status_code,
            headers={**(exc.headers or {}), "X-Request-ID": request_id},
            content={
                "code": code,
                "message": message,
                "data": {},
                "request_id": request_id,
            },
        )

    @app.exception_handler(Exception)
    async def internal_error_handler(
        request: Request,
        exc: Exception,
    ) -> JSONResponse:
        request_id = getattr(request.state, "request_id", str(uuid4()))
        logger.error(
            "request_failed",
            extra={
                "request_id": request_id,
                "error_type": type(exc).__name__,
            },
        )
        return JSONResponse(
            status_code=500,
            headers={"X-Request-ID": request_id},
            content={
                "code": "INTERNAL_ERROR",
                "message": "An internal error occurred",
                "data": {},
                "request_id": request_id,
            },
        )

    return app


app = create_app()
