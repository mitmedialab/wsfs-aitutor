"""Write down what the backend and the documents' host say to each other, for
the host's tests to hold themselves to:

    python -m scripts.write_backend_shapes

`hocuspocus/test/backend-shapes.json` has the JSON schema of every body that
goes between them (`routes/internal_documents.py`, `wsfs/host.py`), by the
name of its class. Those routes are in no OpenAPI. Run this after changing one
of them: `scripts/__tests__/backend_shapes.py` fails while the file is behind.
"""

from __future__ import annotations

import json
from pathlib import Path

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


def describe() -> str:
    """The file as it should be."""
    shapes = {shape.__name__: shape.model_json_schema() for shape in SHAPES}
    return json.dumps(shapes, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


if __name__ == "__main__":
    _ = WHERE.write_text(describe(), encoding="utf-8")
    print(f"wrote {WHERE}")
