"""Every AI-service route except `/` and `/health` (pass or fail only) requires the shared internal token."""
import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.main import app

PUBLIC_PATHS = {"/", "/health"}
HEADER = "x-ai-internal-token"


def _protected_routes():
    # The OpenAPI schema lists every route, including those of included routers
    # (FastAPI 0.150+ no longer flattens them into app.routes).
    for path, operations in app.openapi()["paths"].items():
        if path not in PUBLIC_PATHS:
            for method in operations:
                yield method.upper(), path


PROTECTED = sorted(_protected_routes())


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def token(monkeypatch):
    monkeypatch.setattr(settings, "AI_INTERNAL_TOKEN", "s3cret-token")
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")
    return "s3cret-token"


@pytest.mark.parametrize("method,path", PROTECTED)
def test_missing_token_is_refused(client, token, method, path):
    resp = client.request(method, path, json={})
    assert resp.status_code == 401


def test_wrong_token_is_refused(client, token):
    resp = client.request("POST", "/jobs/grade-exam", json={}, headers={HEADER: "s3cret-tokeX"})
    assert resp.status_code == 401


@pytest.mark.parametrize("method,path", PROTECTED)
def test_unset_token_outside_development_fails_closed(client, monkeypatch, method, path):
    monkeypatch.setattr(settings, "AI_INTERNAL_TOKEN", "")
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")
    resp = client.request(method, path, json={})
    assert resp.status_code == 503


def test_health_needs_no_token(client, token, monkeypatch):
    from app.api.routes import health

    async def ready():
        return True

    monkeypatch.setattr(health, "ready", ready)
    assert client.get("/health").status_code == 200
    assert client.get("/").status_code == 200

