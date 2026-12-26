from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from app.db.session import get_engine
from app.main import create_app


class UnavailableEngine:
    def connect(self):
        raise OperationalError("connect", {}, RuntimeError("database unavailable"))


def test_application_starts_without_database_and_live_is_available():
    with TestClient(create_app()) as client:
        response = client.get(
            "/api/v1/health/live",
            headers={"X-Request-ID": "client-supplied"},
        )

    assert response.status_code == 200
    assert response.json()["data"] == {"status": "alive"}
    assert response.json()["request_id"] == response.headers["X-Request-ID"]
    assert response.json()["request_id"] != "client-supplied"


def test_ready_reports_database_available_with_request_identifier():
    from sqlalchemy import create_engine

    app = create_app()
    app.dependency_overrides[get_engine] = lambda: create_engine("sqlite://")

    with TestClient(app) as client:
        response = client.get("/api/v1/health/ready")

    assert response.status_code == 200
    assert response.json()["data"] == {"status": "ready", "database": "up"}
    assert response.json()["request_id"] == response.headers["X-Request-ID"]


def test_ready_reports_dependency_unavailable_without_connection_details():
    app = create_app()
    app.dependency_overrides[get_engine] = UnavailableEngine

    with TestClient(app) as client:
        response = client.get("/api/v1/health/ready")
        live_response = client.get("/api/v1/health/live")

    assert response.status_code == 503
    assert response.json() == {
        "code": "DEPENDENCY_UNAVAILABLE",
        "message": "A required service is unavailable",
        "data": {"status": "not_ready", "database": "down"},
        "request_id": response.headers["X-Request-ID"],
    }
    assert live_response.status_code == 200


def test_validation_not_found_and_server_errors_use_the_api_envelope():
    from fastapi import FastAPI
    from pydantic import BaseModel

    app = create_app()

    class Payload(BaseModel):
        count: int

    @app.post("/api/v1/test-validation")
    def validate_payload(payload: Payload):
        return payload

    @app.get("/api/v1/test-error")
    def raise_error():
        raise RuntimeError("internal detail must not be returned")

    with TestClient(app, raise_server_exceptions=False) as client:
        invalid = client.post("/api/v1/test-validation", json={"count": "nope"})
        missing = client.get("/api/v1/missing")
        failed = client.get("/api/v1/test-error")

    for response, expected_code in (
        (invalid, "VALIDATION_ERROR"),
        (missing, "NOT_FOUND"),
        (failed, "INTERNAL_ERROR"),
    ):
        assert response.status_code in (422, 404, 500)
        assert response.json()["code"] == expected_code
        assert response.json()["request_id"] == response.headers["X-Request-ID"]
    assert "internal detail" not in failed.text
