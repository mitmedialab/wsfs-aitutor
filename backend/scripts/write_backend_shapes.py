"""Write down what the backend and the documents' host say to each other, for
the host's tests to hold themselves to:

    python -m scripts.write_backend_shapes

`hocuspocus/test/backend-shapes.json` has the JSON schema of every body that
goes between them (`routes/internal_documents.py`, `wsfs/host.py`), by the
name of its class. Those routes are in no OpenAPI. Under `examples` it has
what no class says: a token as `host.sign_token` signs one, with the secret
it was signed with and what it says, and the bodies that `host.Host` posts
to have a document pulled and closed. Run this after changing any of them:
`scripts/__tests__/backend_shapes.py` fails while the file is behind.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import UUID

import httpx

from pydantic import BaseModel

from routes import internal_documents
from wsfs import host

WHERE = Path(__file__).resolve().parents[2] / "hocuspocus" / "test" / "backend-shapes.json"

SHAPES: tuple[type[BaseModel], ...] = (
    host.StoredDocument,
    host.HandedIn,
    host.PlacedEdit,
    internal_documents.StoreRequest,
    internal_documents.StoreAnswer,
    internal_documents.MergeRequest,
    internal_documents.MergeAnswer,
    internal_documents.Waiting,
)


SECRET = "test-secret-for-the-shapes-file"
"""Of nothing: it signs the example and nothing else."""
ENTRY, NAME = UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), UUID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
USER = UUID("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
EXPIRES = int(datetime(2100, 1, 1, tzinfo=timezone.utc).timestamp())
"""The first second of 2100, so that the example is the same whenever it is written."""


async def _posted() -> dict[str, list[Any]]:
    """What `host.Host` posts for each errand, as the host would receive it."""
    posted: dict[str, list[Any]] = {"pull": [], "close": []}

    def take(request: httpx.Request) -> httpx.Response:
        posted[request.url.path.rsplit("/", 1)[-1]].append(json.loads(request.content))
        return httpx.Response(200)

    asked = host.Host("http://the-host", SECRET, transport=httpx.MockTransport(take))
    room = host.name_room(ENTRY, NAME)
    await asked.pull(room)
    await asked.close(room, None)
    await asked.close(room, USER)
    return posted


def give_examples() -> dict[str, Any]:
    room = host.name_room(ENTRY, NAME)
    posted = asyncio.run(_posted())
    return {
        "secret": SECRET,
        "token": host.sign_token(room, USER, writable=True, secret=SECRET, expires=EXPIRES),
        "pass": {"room": room, "user": str(USER), "write": True, "exp": EXPIRES},
        "pull": posted["pull"][0],
        "close": posted["close"],
    }


def describe() -> str:
    """The file as it should be."""
    shapes: dict[str, Any] = {shape.__name__: shape.model_json_schema() for shape in SHAPES}
    assert "examples" not in shapes
    shapes["examples"] = give_examples()
    return json.dumps(shapes, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    _ = WHERE.write_text(describe(), encoding="utf-8")
    print(f"wrote {WHERE}")
