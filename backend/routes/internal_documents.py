"""What the documents' host (`hocuspocus/`) asks of this backend: a file's
document, to load it and to store it (`wsfs/documents.py`).

For the host alone, which shows `HOCUSPOCUS_SECRET`. None of these is in the
OpenAPI that the frontend's client is generated from.
"""

from __future__ import annotations

from base64 import b64decode
from datetime import datetime, timedelta
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel

from wsfs import documents
from wsfs.backend import Backend, backend_dependency
from wsfs.host import HandedIn, PlacedEdit, StoredDocument, is_the_host
from wsfs.main import (
    NotText,
    NotTheLoader,
    OtherDocument,
    Unreadable,
    load_document,
    merge_for_host,
    store_document,
)

MISSED = timedelta(seconds=5)
"""How old something waiting is when the host must have missed being told of it."""


def _only_the_host(authorization: Annotated[str | None, Header()] = None) -> None:
    if not is_the_host(authorization):
        raise HTTPException(401, "Only for the documents' host.")


router = APIRouter(prefix="/internal/documents", dependencies=[Depends(_only_the_host)], include_in_schema=False)

merge_router = APIRouter(prefix="/internal", dependencies=[Depends(_only_the_host)], include_in_schema=False)


class StoreRequest(BaseModel):
    loader: UUID
    """Which host this is: what it said as it loaded the document. One that is
    not the last to have loaded it is answered 412, and nothing is changed."""
    state: str
    """The whole document as one Yjs update, in base64."""
    text: str
    """What it says."""
    revision: int
    """Above that of every state before it."""
    quiet: bool
    """Nobody is typing: what it says is to be what the file says."""
    absorbed: list[UUID] = []
    """What browsers brought that `state` has, each by its key
    (`HandedIn.key`). It lets go of updates only, never of a write."""
    wrote: UUID | None = None
    """The one write (`HandedIn.key`, kind `write`) that `state` has, as the
    answer of `POST /internal/merge` made it. It is let go in the transaction
    that stores this state."""


class StoreAnswer(BaseModel):
    updates: list[HandedIn]
    """Everything that waits after this store, oldest first."""
    includes: UUID | None = None
    """The newest version of the file's text that the document includes once it
    has what was stored and every update listed here, after whatever this
    store made (`documents.find_included`). Null for a deleted file."""


class MergeRequest(BaseModel):
    entry: UUID
    text: str
    """What the document says now."""
    base: UUID
    after: UUID
    """A waiting write (`HandedIn.base`, `HandedIn.after`)."""


class MergeAnswer(BaseModel):
    edits: list[PlacedEdit]
    """What to change in `text` for the document to have the write, with what
    people typed in it since: in order, none overlapping, counted in UTF-16
    units of `text` as it was sent."""


class Waiting(BaseModel):
    entry: UUID
    name: UUID
    since: datetime
    """Since when the host has owed the document a look."""


# Before the routes below, whose paths it would otherwise be taken for.
@router.get("/waiting")
async def list_waiting(backend: Backend = Depends(backend_dependency)) -> list[Waiting]:
    """The documents that the host owes a look and has not come for, the one
    that has waited longest first: those with something waiting, and those
    whose document may say what is no version yet (`documents.owe`). The host
    loads each if need be and stores it, quietly once nobody types."""
    async with backend.database.reading() as session:
        waiting = await documents.list_waiting(session, MISSED)
    return [Waiting(entry=one.entry, name=one.name, since=one.since) for one in waiting]


@router.get("/{entry_id}/{name}")
async def load(
    entry_id: UUID, name: UUID, loader: UUID | None = None, backend: Backend = Depends(backend_dependency)
) -> StoredDocument:
    """404 for what is no file of text, 409 when the file has another document.

    `loader` (in the query) is an id that the host gives itself for this
    document. It says it as it loads the document, and again when a store of
    its was turned away. The one that said so last has the document, and only
    it may store it: a host that died with a store on its way changes nothing
    once another has loaded what it had (`documents.claim`).

    WITHOUT IT, NOTHING IS CLAIMED, and that is how a host asks what waits for
    a document it has open. It has such a question and a store on their way at
    once. If the question claimed, one that died could have it arrive after
    the next host loaded, and its late store would be taken after all. A host
    never has a claim and a store on their way at once: it stores nothing
    until its claim is answered."""
    try:
        return await load_document(backend, entry_id, name, loader)
    except NotText as none:
        raise HTTPException(404, str(none) or "no such file of text")
    except OtherDocument:
        raise HTTPException(409, "the file has another document")


@router.put("/{entry_id}/{name}")
async def store(
    entry_id: UUID, name: UUID, body: StoreRequest, backend: Backend = Depends(backend_dependency)
) -> StoreAnswer:
    """Refused as `load` is. One no newer than what is stored changes nothing,
    and is answered like any other.

    412 FROM A HOST THAT IS NOT THE LAST TO HAVE LOADED THE DOCUMENT
    (`StoreRequest.loader`). Only whether there is such a file (404) and
    whether `name` is its document (409) are looked at first, and nothing is
    changed: no state, no version, nothing let go, nothing owed or paid. A host
    that is alive loads the document again and stores again.

    THE HOST'S RULE IS ITS OWN, and is not a person's. What it sends is stored
    when (a) `name` is still the file's document and (b) `revision` is above
    what is stored. Its text becomes what the file says when also `quiet`, and
    (c) nothing waits that it has not absorbed (`absorbed`). It need not have
    seen the file's newest version, as a browser's save must: it answers for
    the updates it was handed, not for a screen. The version that makes has
    `origin: merge` and no author. Who typed is not asked: a `user` in the
    body is ignored.

    WHAT WAITS IS LET GO BY KEY, with the state that has it, and by nothing
    else: updates by `absorbed`, a write by `wrote`. No version is made while
    anything waits after that. A key that names nothing waiting lets nothing
    go and is answered like any other: its
    first answer was lost. When the document has ended meanwhile (bytes were
    written over the file), this is the 404 or 409 above."""
    try:
        updates, includes = await store_document(
            backend,
            entry_id,
            name,
            loader=body.loader,
            state=b64decode(body.state),
            text=body.text,
            revision=body.revision,
            quiet=body.quiet,
            absorbed=body.absorbed,
            wrote=body.wrote,
        )
    except NotText as none:
        raise HTTPException(404, str(none) or "no such file of text")
    except OtherDocument:
        raise HTTPException(409, "the file has another document")
    except NotTheLoader:
        raise HTTPException(412, "another host has loaded the document since")
    return StoreAnswer(updates=updates, includes=includes)


@merge_router.post("/merge")
async def merge(body: MergeRequest, backend: Backend = Depends(backend_dependency)) -> MergeAnswer:
    """What a waiting write changes in the document as it is now. Nothing is
    written here and no workspace is held: the host makes the edits in a copy,
    stores that with `wrote`, and only then lets people see them.

    All three texts are taken with line feeds, as a document has them. 404
    unless `base` and `after` are versions of this file's text. 410 when one of
    them can't be read: the host lets the write go without making anything of
    it. The file has it as a version all the same, but once the document is
    next stored quietly the file says what the document does, which lacks the
    write. Nothing else can be done with a text nobody can read."""
    try:
        edits = await merge_for_host(backend, body.entry, text=body.text, base=body.base, after=body.after)
    except NotText:
        raise HTTPException(404, "no such versions of this file's text")
    except Unreadable:
        raise HTTPException(410, "a version of the write can't be read")
    return MergeAnswer(edits=edits)
