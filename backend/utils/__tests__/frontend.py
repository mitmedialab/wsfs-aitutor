"""How long a browser may keep each file of the built frontend.

Over a bare Starlette app serving a made-up build, as `main.py` mounts the
real one in a deployment (it doesn't in tests).
"""

from __future__ import annotations

from pathlib import Path

from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.routing import Mount

from utils.frontend import ASK_AGAIN, KEEP, Frontend, is_hashed


def _build(root: Path) -> Path:
    files = {
        "index.html": "<!doctype html><p>home",
        "app/index.html": "<!doctype html><p>app",
        "_app/version.json": '{"version":"1"}',
        "_app/immutable/entry/start.AbC123.js": "export {}",
        "pyright.worker.js": "self.onmessage = () => {}",
    }
    for name, text in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(text)
    return root


def _client(build: Path) -> AsyncClient:
    app = Starlette(routes=[Mount("/", Frontend(directory=build, html=True))])
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def test_a_hashed_file_is_kept_and_the_rest_asked_for_again(tmp_path: Path):
    async with _client(_build(tmp_path)) as client:
        chunk = await client.get("/_app/immutable/entry/start.AbC123.js")
        home = await client.get("/")
        page = await client.get("/app/")
        version = await client.get("/_app/version.json")
        worker = await client.get("/pyright.worker.js")

    assert chunk.status_code == 200
    assert chunk.headers["Cache-Control"] == KEEP
    for response in (home, page, version, worker):
        assert response.status_code == 200
        assert response.headers["Cache-Control"] == ASK_AGAIN


async def test_a_page_asked_for_again_is_confirmed_without_being_sent(tmp_path: Path):
    """`no-cache` costs a 304, not the file, when the browser's copy is current."""
    async with _client(_build(tmp_path)) as client:
        first = await client.get("/")
        again = await client.get("/", headers={"If-None-Match": first.headers["ETag"]})

    assert again.status_code == 304
    assert again.headers["Cache-Control"] == ASK_AGAIN


async def test_a_missing_hashed_file_is_not_kept(tmp_path: Path):
    """A 404 kept for a year would outlast the update that brings the file."""
    async with _client(_build(tmp_path)) as client:
        missing = await client.get("/_app/immutable/entry/start.Gone99.js")

    assert missing.status_code == 404
    assert missing.headers.get("Cache-Control") != KEEP
    assert "Last-Modified" not in missing.headers


async def test_a_builds_own_not_found_page_is_not_kept(tmp_path: Path):
    build = _build(tmp_path)
    (build / "404.html").write_text("<!doctype html><p>not here")
    async with _client(build) as client:
        missing = await client.get("/_app/immutable/entry/start.Gone99.js")

    assert missing.status_code == 404
    assert missing.headers["Cache-Control"] == ASK_AGAIN


def test_only_files_under_app_immutable_are_hashed():
    assert is_hashed("_app/immutable/chunks/x.js")
    assert not is_hashed("_app/version.json")
    assert not is_hashed("app/immutable/x.js")
    assert not is_hashed("index.html")
