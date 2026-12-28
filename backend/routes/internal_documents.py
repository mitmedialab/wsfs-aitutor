"""What the documents' host (`hocuspocus/`) asks of this backend: a file's
document, to load it and to store it (`wsfs/documents.py`).

For the host alone, which shows `HOCUSPOCUS_SECRET`. None of these is in the
OpenAPI that the frontend's client is generated from.
"""

from __future__ import annotations

from base64 import b64decode
from datetime import timedelta
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel

from wsfs import documents
from wsfs.backend import Backend, backend_dependency
from wsfs.host import HandedIn, StoredDocument, is_the_host
from wsfs.main import NotText, OtherDocument, load_document, store_document

MISSED = timedelta(seconds=5)
"""How old something waiting is when the host must have missed being told of it."""


def _only_the_host(authorization: Annotated[str | None, Header()] = None) -> None:
    if not is_the_host(authorization):
        raise HTTPException(401, "Only for the documents' host.")


router = APIRouter(prefix="/internal/documents", dependencies=[Depends(_only_the_host)], include_in_schema=False)


class StoreRequest(BaseModel):
    state: str
    """The whole document as one Yjs update, in base64."""
    text: str
    """What it says."""
    revision: int
    """Above that of every state before it."""
    quiet: bool
    """Nobody is typing: what it says is to be what the file says."""
    absorbed: int | None = None
    """The newest of what browsers brought (`HandedIn.id`) that `state` has."""


class StoreAnswer(BaseModel):
    updates: list[HandedIn]
    """What browsers brought since `absorbed`."""


class Waiting(BaseModel):
    entry: UUID
    name: UUID


# Before the routes below, whose paths it would otherwise be taken for.
@router.get("/waiting")
async def list_waiting(backend: Backend = Depends(backend_dependency)) -> list[Waiting]:
    """The documents with something waiting that the host has not come for."""
    async with backend.database.reading() as session:
        waiting = await documents.list_waiting(session, MISSED)
    return [Waiting(entry=one.entry, name=one.name) for one in waiting]


@router.get("/{entry_id}/{name}")
async def load(entry_id: UUID, name: UUID, backend: Backend = Depends(backend_dependency)) -> StoredDocument:
    """404 for what is no file of text, 409 when the file has another document."""
    try:
        return await load_document(backend, entry_id, name)
    except NotText:
        raise HTTPException(404, "no such file of text")
    except OtherDocument:
        raise HTTPException(409, "the file has another document")


@router.put("/{entry_id}/{name}")
async def store(
    entry_id: UUID, name: UUID, body: StoreRequest, backend: Backend = Depends(backend_dependency)
) -> StoreAnswer:
    """Refused as `load` is. One no newer than what is stored changes nothing,
    and is answered like any other.

    THE HOST'S RULE IS ITS OWN, and is not a person's. What it sends is stored
    when (a) `name` is still the file's document and (b) `revision` is above
    what is stored. Its text becomes what the file says when also `quiet`, and
    (c) nothing waits that it has not absorbed (`absorbed`). It need not have
    seen the file's newest version, as a browser's save must: it answers for
    the updates it was handed, not for a screen. The version that makes has
    `origin: merge` and no author. Who typed is not asked: a `user` in the
    body is ignored."""
    try:
        updates = await store_document(
            backend,
            entry_id,
            name,
            state=b64decode(body.state),
            text=body.text,
            revision=body.revision,
            quiet=body.quiet,
            absorbed=body.absorbed,
        )
    except NotText:
        raise HTTPException(404, "no such file of text")
    except OtherDocument:
        raise HTTPException(409, "the file has another document")
    return StoreAnswer(updates=updates)
