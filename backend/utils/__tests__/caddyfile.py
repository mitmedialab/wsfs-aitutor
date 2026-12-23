"""What Caddy sends itself (`backend/Caddyfile`) says what the backend would
have said: a script without the isolation headers is one the kernels' page may
not load."""

from __future__ import annotations

import re
from pathlib import Path

from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.routing import Mount

from main import CrossOriginIsolationHeaders
from utils.frontend import Frontend

CADDYFILE = Path(__file__).parents[2] / "Caddyfile"
A_FILES_OWN = {"content-type", "content-length", "last-modified", "etag", "accept-ranges"}


async def test_a_built_file_has_the_same_headers_from_caddy_as_from_the_backend(tmp_path: Path):
    script = tmp_path / "_app/immutable/entry/start.AbC123.js"
    script.parent.mkdir(parents=True)
    _ = script.write_text("export {}")
    app = Starlette(routes=[Mount("/", Frontend(directory=tmp_path, html=True))])
    app.add_middleware(CrossOriginIsolationHeaders)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/_app/immutable/entry/start.AbC123.js")
    said = {name: value for name, value in response.headers.items() if name not in A_FILES_OWN}

    block = re.search(r"\thandle @built \{\n(.*?)\n\t\}\n", CADDYFILE.read_text(), re.DOTALL)
    assert block is not None
    assert said == {
        name.lower(): value for name, value in re.findall(r'^\t\theader (\S+) "(.*)"$', block[1], re.MULTILINE)
    }
