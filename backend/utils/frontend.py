"""The built frontend, served at `/` in a deployment, and how long a browser
may keep each of its files.

SvelteKit names every script, style and asset under `_app/immutable/` after
a hash of what it holds, so a browser may keep those for good. Everything
else (the pages, `_app/version.json`, the workers without a hash) keeps its
name from one build to the next, so a browser asks again each time it needs
one (`no-cache`: it may keep a copy, and a 304 says the copy is current).

Without a `Cache-Control`, a browser guesses how long a file stays fresh
from its `Last-Modified`, often hours. A page it kept from the build before
an update then asks for scripts the update deleted, and doesn't load.
"""

from pathlib import PurePath

from starlette.responses import Response
from starlette.staticfiles import StaticFiles
from starlette.types import Scope

KEEP = "public, max-age=31536000, immutable"
ASK_AGAIN = "no-cache"


def is_hashed(path: str) -> bool:
    """Whether the file at `path` (relative to the build) is named after
    its content."""
    return PurePath(path).parts[:2] == ("_app", "immutable")


class Frontend(StaticFiles):
    """`StaticFiles`, saying how long each file may be kept. A file that
    isn't there is never kept, hashed or not: it may be there after an
    update that was still being copied. (Starlette answers it with a bare
    404, which no browser keeps; a build's own `404.html` is asked for
    again.)"""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        found = response.status_code in (200, 304)
        response.headers["Cache-Control"] = KEEP if found and is_hashed(path) else ASK_AGAIN
        return response
