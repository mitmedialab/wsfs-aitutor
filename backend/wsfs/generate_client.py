"""Regenerate the client's view of the wsfs contract, tutor routes included.

    backend/.venv/bin/python backend/wsfs/generate_client.py

Writes `openapi.generated.json` and `schema.generated.d.ts` into
`frontend/src/lib/wsfs/`, beside the client that imports them.
Both are outputs: the `.generated` in their names is there so that a hand edit
announces itself as something the next run will discard.

A router has a schema only once an app includes it, so this builds one -- a
stub app holding the two module-level routers (`wsfs.main.router` and
`llms.tutor.routes.router`), and nothing else. The document is a function of
the declared shapes: importing the routers connects to nothing (the backend
and the tutor are built on first use, and this never uses them), nothing is
served, and nothing here is meant to be imported.

The backend is the `backend/` directory that holds `pyproject.toml`, found by
walking up from here; the frontend is its sibling `frontend/`.
"""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from fastapi import FastAPI

HERE = pathlib.Path(__file__).resolve().parent

BACKEND = next(
    parent / "backend"
    for parent in HERE.parents
    if (parent / "backend" / "pyproject.toml").is_file()
)
"""What has to be on `sys.path` for `wsfs` to import the way the app imports it."""

ROOT = BACKEND.parent
"""The repository root."""

FRONTEND = ROOT / "frontend"
"""The SvelteKit app, where `npx` is run from."""

CLIENT = FRONTEND / "src" / "lib" / "wsfs"
"""The wsfs client, which imports both outputs."""

DOCUMENT = CLIENT / "openapi.generated.json"
TYPES = CLIENT / "schema.generated.d.ts"

sys.path.insert(0, str(BACKEND))


def _stub() -> "FastAPI":
    from fastapi import FastAPI

    from llms.tutor.routes import router as tutor_router
    from wsfs.main import router

    app = FastAPI(title="wsfs schema stub")
    app.include_router(router)
    # The tutor's routes share the prefix and the client, so the document
    # describes both. Its tutor is never asked anything: a schema says what an
    # answer looks like, and describing that never asks anybody for one.
    app.include_router(tutor_router)
    return app


def write_types(document: pathlib.Path, into: pathlib.Path) -> None:
    _ = subprocess.run(
        ["npx", "--yes", "openapi-typescript@7", str(document), "-o", str(into)],
        check=True,
        cwd=FRONTEND,
    )


def main() -> None:
    _ = DOCUMENT.write_text(json.dumps(_stub().openapi(), indent=2) + "\n")
    write_types(DOCUMENT, TYPES)
    print(f"wrote {DOCUMENT.name} and {TYPES.name}")


if __name__ == "__main__":
    main()
