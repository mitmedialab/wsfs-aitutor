"""What `main.py`'s middleware promises about every response."""

from conftest import TestClient

from fastapi.middleware.cors import CORSMiddleware

from utils.admission import Admission


async def test_every_response_is_cross_origin_isolated(test_client: TestClient):
    """The kernels need `SharedArrayBuffer`, which only an isolated page gets."""
    response = await test_client.get("/desmos/available")

    assert response.headers["Cross-Origin-Embedder-Policy"] == "require-corp"
    assert response.headers["Cross-Origin-Opener-Policy"] == "same-origin"
    assert response.headers["Cross-Origin-Resource-Policy"] == "cross-origin"


def test_cors_wraps_the_admission_gate():
    """A 503 the gate sheds still carries CORS headers, so the page that
    asked can read it and wait, rather than seeing a network error.

    `user_middleware` lists the outermost first.
    """
    from main import app

    order: list[object] = [middleware.cls for middleware in app.user_middleware]

    assert order.index(CORSMiddleware) < order.index(Admission)
