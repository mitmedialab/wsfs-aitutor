"""Every transaction that was declined, kept.

The five logs record what happened. This records what was ASKED and not
granted, and it exists because the two are not the same story. A user whose
write loses a compare-and-swap has typed something real; a server that answers
"no" and keeps nothing has destroyed it. Afterwards nobody -- not the user, not
a client offering to recover it, not anyone reading the history back -- can say
what they had.

So: what a refusal records is exactly what applying it would have written. A
refused move leaves a name and a parent, a refused create leaves a name, a
parent, a deletion and its content, a refused write leaves its text. The
pairing is `models.find_refused_table`, and it is driven off `service._writes` so the
two cannot drift.

Two refusals are kept apart from the rest, in their own tables. `ENTRY_UNKNOWN`
has no entry to attribute anything to, and `ID_TAKEN` is a client minting badly
rather than a user losing a race -- both are worth being able to count on their
own. What was asked is kept beside them all the same, as for every refusal.

ALWAYS, AND UNDER WHOEVER SENT IT (`spent`). Every row here is by its id and
its sender, and is read back to that sender alone (`find_kept`): a snapshot of
theirs names it. So `record` keeps what it is given whatever else the id has
been used for and by whomever: two people's rows under one id are two
people's work, and neither reads as the other's. That somebody sent an id
which was applied for another person is counted too (`wsfs_taken_ids`).

AND WHAT AN ID SAYS TO SOMEBODY, IT GOES ON SAYING. The first thing they had
kept under it is what it reads back as, to them. They may send it again and
have it applied, if it says what was kept (`says_what_was_kept`). What they
send under it that says something else is kept as well, in a later row, and
answered `ID_TAKEN`.

WHAT THIS MUST NOT TOUCH. These rows carry no position, which is what keeps
them out of the event stream and out of the delta chain a read folds. Not by
filtering -- by being in tables neither ever looks at. Recording a refusal
cannot change what was accepted: by the time anything here runs, the answer is
given. Nor does it spend the id on a change, for its sender or anybody else:
whoever sends it next may have it applied.
"""

from __future__ import annotations

import logging
from collections.abc import Collection
from typing import Any
from uuid import UUID

from sqlmodel import col, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession

from .contract import (
    BinaryBody,
    Body,
    Create,
    Delete,
    Move,
    Refusal,
    Rename,
    Reparent,
    Save,
    SubmittedRequest,
    TextBody,
    Undelete,
    Write,
)
from . import held_bytes
from .diff import apply_deltas, diff_to_delta
from .models import (
    CONTENT,
    REFUSED_CONTENT,
    REFUSED_LOGS,
    RefusedBlob,
    RefusedDeletion,
    RefusedName,
    RefusedParent,
    RefusedRow,
    RefusedText,
    RefusedTextCache,
    TakenId,
    UnknownEntry,
    find_refused_table,
)
from .text import DamagedText, Text

_log = logging.getLogger(__name__)

ELSEWHERE = {Refusal.ENTRY_UNKNOWN, Refusal.ID_TAKEN}


def _storable(name: str) -> str:
    """A name a `text` column can actually hold.

    Recording what was REFUSED means recording things that were refused for
    being malformed, and a Postgres text column rejects exactly one byte no
    matter how it is quoted: U+0000. So it is dropped here, and only here.

    Nothing recoverable is lost. This runs on a name that has already been
    declined, and the reason stored beside it says why -- a client asking what
    it sent is answered by `NAME_INVALID`, not by getting the bad bytes back.
    """
    return name.replace("\x00", "")


def _common(submission: Any, request: SubmittedRequest, reason: str) -> dict[str, Any]:
    return {
        "transaction": request.transaction,
        "entry_id": request.id,
        "workspace_id": submission.workspace,
        "user_id": submission.user,
        "op": request.op,
        "reason": reason,
        "utc_offset": request.offset,
    }


def _read_wanted_name(request: SubmittedRequest) -> tuple[str, UUID | None] | None:
    """The name this asked for, and the token it presented for it."""
    if isinstance(request, Create):
        return request.name, None
    if isinstance(request, (Rename, Move)):
        return request.name, request.name_version
    return None


def _read_wanted_parent(request: SubmittedRequest) -> tuple[UUID | None, UUID | None] | None:
    if isinstance(request, Create):
        return request.parent, None
    if isinstance(request, (Reparent, Move)):
        return request.parent, request.parent_version
    return None


def _read_wanted_deletion(request: SubmittedRequest) -> tuple[bool, UUID | None] | None:
    """A create and an undelete ask to be alive; a delete asks to be gone."""
    if isinstance(request, (Create, Undelete)):
        return False, None
    if isinstance(request, Delete):
        return True, request.seen_versions.deleted_version
    return None


def _read_wanted_body(request: SubmittedRequest) -> tuple[Body | None, UUID | None]:
    if isinstance(request, Create):
        return request.content, None
    if isinstance(request, Write):
        return request.content, request.content_version
    if isinstance(request, Save):
        return TextBody(content=request.content), request.content_version
    return None, None


async def _accepted_position(submission: Any, presented_version: UUID | None) -> int | None:
    """Where in the entry's history the token this request claimed sits."""
    if presented_version is None:
        return None
    for log in CONTENT:
        row = await submission.session.get(log, presented_version)
        if row is not None:
            return row.position
    return None


async def _find_named_refusal(
    submission: Any, predecessor: UUID | None, entry_id: UUID
) -> RefusedText | None:
    """This client's own earlier refused write, if it named one it still has.

    Scoped to the user as well as the entry: a predecessor is a claim about
    what THIS client sent before, and one client must not be able to describe
    its text as a diff against another's.

    Newest first, because a transaction may be refused again, for another
    reason, and leaves a second row then -- and the newest is the one whose
    text a client counting on this would have been holding.
    """
    if predecessor is None:
        return None
    refusal = (
        await submission.session.exec(
            select(RefusedText)
            .where(
                col(RefusedText.transaction) == predecessor,
                col(RefusedText.entry_id) == entry_id,
                col(RefusedText.user_id) == submission.user,
            )
            .order_by(desc(col(RefusedText.timestamp)))
        )
    ).first()
    return refusal


async def text_of(session: AsyncSession, text: Text, row: RefusedText) -> str:
    """What a refused write was trying to say.

    Its cached text when this is the newest the client kept for the entry.
    Otherwise walks `basis` back to something the accepted history can answer
    -- a position, or the empty text a file had before anyone wrote to it --
    and folds forwards.

    WHICH OF THOSE TWO IT WAS CANNOT BE READ OFF THE TOKEN. A token nobody had
    issued when the row was written, because the write overtook the create it
    depends on, names a real version once that create lands: the row's delta
    is its whole text, and folded onto the starter it says the starter twice.
    So both are folded, and `size` says which one is the text that was sent:
    the two differ by the length of the base, all the way down the chain.
    Raises `DamagedText` when neither is.
    """
    cached = await _read_cache(session, row)
    if cached is not None and _is_as_sent(row, cached):
        return cached

    chain: list[RefusedText] = []
    chain_ids: set[UUID] = set()
    link: RefusedText | None = row
    while link is not None:
        if link.id in chain_ids:
            raise DamagedText(f"refused write {link.id} is its own basis")
        chain_ids.add(link.id)
        chain.append(link)
        link = (
            None
            if link.basis is None
            else await session.get(RefusedText, link.basis)
        )

    bases = {"", await _read_presented(session, text, chain[-1])}
    readings = [_fold_onto(base, chain) for base in bases]
    for reading in readings:
        if reading is not None and _is_as_sent(row, reading):
            return reading
    raise DamagedText(f"refused write {row.id} does not read back as the {row.size} bytes it was")


def _is_as_sent(row: RefusedText, content: str) -> bool:
    return len(content.encode()) == row.size


def _fold_onto(base: str, chain: list[RefusedText]) -> str | None:
    """`base` with the chain (newest first) folded onto it, or None when its
    deltas do not fit there, which is ordinary for the base they were not
    taken against."""
    try:
        return apply_deltas(base, [refusal.delta for refusal in reversed(chain)])
    except ValueError:
        return None


async def _read_presented(session: AsyncSession, text: Text, anchor: RefusedText) -> str:
    """The accepted text the oldest of a chain presented, empty if none."""
    if anchor.presented_version is None:
        return ""
    position = await _position_of(session, anchor.presented_version)
    try:
        return "" if position is None else await text.at(session, anchor.entry_id, position)
    except DamagedText:
        return ""  # this one may have been kept whole, and then reads without it


async def _position_of(session: AsyncSession, presented_version: UUID) -> int | None:
    for log in CONTENT:
        row = await session.get(log, presented_version)
        if row is not None:
            return row.position
    return None


async def _read_cache(session: AsyncSession, row: RefusedText) -> str | None:
    cache_row = (
        await session.exec(
            select(RefusedTextCache).where(col(RefusedTextCache.refusal_id) == row.id)
        )
    ).first()
    return None if cache_row is None else cache_row.content


async def _remember(submission: Any, row: RefusedText, content: str) -> None:
    """Re-anchor this client's refused chain for this entry at `row`.

    One row per entry per user, replaced rather than appended: the only text a
    later refusal will be diffed against is the newest one, and keeping the
    rest would be keeping a whole history of things that did not happen.
    """
    cache_row = (
        await submission.session.exec(
            select(RefusedTextCache).where(
                col(RefusedTextCache.entry_id) == row.entry_id,
                col(RefusedTextCache.user_id) == row.user_id,
            )
        )
    ).first()
    if cache_row is None:
        submission.session.add(
            RefusedTextCache(
                entry_id=row.entry_id,
                user_id=row.user_id,
                refusal_id=row.id,
                content=content,
            )
        )
        return
    cache_row.refusal_id = row.id
    cache_row.content = content
    submission.session.add(cache_row)


async def _record_content(
    submission: Any, request: SubmittedRequest, reason: str
) -> RefusedRow | None:
    """Adds the text row itself, rather than handing it back, because the
    cache has to be anchored at a row that exists. A blob has no cache and no
    delta, so it goes back the ordinary way."""
    body, presented_version = _read_wanted_body(request)
    if body is None:
        return None
    common = _common(submission, request, reason)

    if isinstance(body, BinaryBody):
        if await held_bytes.are_somebody_elses(submission.session, submission.workspace, body.hash):
            # Whatever else it was refused for, and whether or not anything
            # judged it: bytes are not this workspace's for having been named
            # here, and this is the reason that says so at every door.
            common["reason"] = Refusal.BYTES_NEVER_STORED
        return RefusedBlob(
            **common,
            presented_version=presented_version,
            hash=body.hash,
            size=body.size,
            mime=body.mime,
            origin=submission.origin_of(request),
        )

    assert isinstance(body, TextBody)
    if await _is_kept(submission, request, reason, body.content):
        return None
    base, basis = await _base_for(submission, request, presented_version)
    row = RefusedText(
        **common,
        presented_version=presented_version,
        basis=basis,
        size=len(body.content.encode()),
        mime="text/plain",
        delta=diff_to_delta(base, after=body.content),
        origin=submission.origin_of(request),
    )
    submission.session.add(row)
    await _remember(submission, row, body.content)
    return None


async def _is_kept(submission: Any, request: SubmittedRequest, reason: str, content: str) -> bool:
    """Whether this very text was kept already for the same reason. A request is
    sent again when its answer is lost, and with every Initialize until one
    is answered. An id used twice for different texts is kept twice."""
    rows = await submission.session.exec(
        select(RefusedText).where(
            col(RefusedText.transaction) == request.transaction,
            col(RefusedText.entry_id) == request.id,
            col(RefusedText.user_id) == submission.user,
            col(RefusedText.reason) == reason,
            col(RefusedText.size) == len(content.encode()),
        )
    )
    for row in rows:
        try:
            if await text_of(submission.session, submission.text, row) == content:
                return True
        except DamagedText:
            continue
    return False


async def _base_for(
    submission: Any, request: SubmittedRequest, presented_version: UUID | None
) -> tuple[str, UUID | None]:
    """The text this delta is taken against, and the refusal it came from.

    Three answers, in the order they are worth having:

      1. the client's own previous refusal, when it named one. A run of
         refusals diverges further from the accepted head with each one, so
         diffing against that head stores the whole divergence again every
         time; diffing against the previous refusal stores what was typed
         since. This is the only reason `predecessor` is on the wire. A save names it
         as the version it goes on from.
      2. the accepted content the request presented -- the ordinary case, and
         the one that makes a lone refusal readable with no chain at all.
      3. nothing, which is a create, or a token the server never issued. The
         delta is then the whole text, which is exactly right: there is no
         earlier state of this file that anybody agreed to.
    """
    predecessor = presented_version if isinstance(request, Save) else getattr(request, "predecessor", None)
    previous_refusal = await _find_named_refusal(submission, predecessor, request.id)
    if previous_refusal is not None:
        try:
            return (
                await text_of(submission.session, submission.text, previous_refusal),
                previous_refusal.id,
            )
        except DamagedText:
            # Only a saving is lost: this one is kept against the accepted
            # text instead, and must not go down with the one before it.
            _log.exception("a kept write to %s cannot be read", request.id)

    position = await _accepted_position(submission, presented_version)
    if position is None:
        return "", None
    try:
        return await submission.text.at(submission.session, request.id, position), None
    except DamagedText:
        # What was typed is kept whole, whatever became of the file under it.
        return "", None


def _property_row(
    submission: Any, request: SubmittedRequest, reason: str, kind: type[RefusedRow]
) -> RefusedRow | None:
    common = _common(submission, request, reason)

    if kind is RefusedName:
        rename = _read_wanted_name(request)
        if rename is None:
            return None
        name, presented_version = rename
        return RefusedName(**common, presented_version=presented_version, name=_storable(name))

    if kind is RefusedParent:
        holder = _read_wanted_parent(request)
        if holder is None:
            return None
        parent, presented_version = holder
        return RefusedParent(**common, presented_version=presented_version, parent_entry_id=parent)

    if kind is RefusedDeletion:
        deletion = _read_wanted_deletion(request)
        if deletion is None:
            return None
        is_deleted, presented_version = deletion
        return RefusedDeletion(**common, presented_version=presented_version, deleted=is_deleted)

    return None


async def find_kept(
    session: AsyncSession,
    table: type[RefusedRow],
    workspace_id: UUID,
    transactions: Collection[UUID],
    user: UUID | None,
) -> dict[tuple[UUID, UUID], Any]:
    """What `user` had refused or kept beside under these ids, by id and
    entry: what each reads back as to them, for everything that reads one
    back (`spent.Reader`). Nothing, for nobody.

    Scoped by the row's own workspace, because a refused create left no entry
    to reach one through.

    ONLY WHAT THEY SENT THEMSELVES. Anybody may have a row under any id, and
    each is read back to its sender alone: what a classmate sent under an id
    is never what somebody's snapshot says, nor what they read by it.

    THE OLDEST OF EACH, so that what an id says never changes once something
    reads it. A request sent again after a dropped connection may be refused
    again and leave a second row, which says the same. One that says something
    else under the same id is kept as every refusal is, and is not what a
    snapshot that named the id saw.

    BY ENTRY TOO. Somebody who spends an id again on another file is refused
    and kept there, and that is nothing the first file ever said.
    """
    if not transactions or user is None:
        return {}
    rows = await session.exec(
        select(table)
        .where(
            col(table.workspace_id) == workspace_id,
            col(table.transaction).in_(transactions),
            col(table.user_id) == user,
        )
        .order_by(col(table.timestamp), col(table.id))
    )
    oldest: dict[tuple[UUID, UUID], Any] = {}
    for row in rows:
        oldest.setdefault((row.transaction, row.entry_id), row)
    return oldest


async def says_what_was_kept(submission: Any, request: SubmittedRequest) -> bool:
    """Whether this request says what was first kept under its id, if its
    sender had anything kept under it: the same entry, and the same name,
    place, liveness, text or bytes.

    A request that was refused is sent again as it was, and may be applied
    then: a write that arrived before the create it needed. One that says
    something else under the id would change what a snapshot that named the id
    reads back as, since what its taker had applied is read first
    (`spent.Reader.reads`)."""
    body, _ = _read_wanted_body(request)
    wanted = {
        RefusedName: _read_wanted_name(request),
        RefusedParent: _read_wanted_parent(request),
        RefusedDeletion: _read_wanted_deletion(request),
    }
    for table in REFUSED_LOGS:
        row: Any = (
            await submission.session.exec(
                select(table)
                .where(col(table.transaction) == request.transaction, col(table.user_id) == submission.user)
                .order_by(col(table.timestamp), col(table.id))
                .limit(1)
            )
        ).first()
        if row is None:
            continue
        if row.entry_id != request.id:
            return False
        if table is RefusedText:
            if not isinstance(body, TextBody):
                return False
            try:
                if await text_of(submission.session, submission.text, row) != body.content:
                    return False
            except DamagedText:
                continue  # nothing reads it back, so nothing can be changed
        elif table is RefusedBlob:
            if not isinstance(body, BinaryBody) or body.hash != row.hash:
                return False
        else:
            said = wanted[table]
            kept = {RefusedName: "name", RefusedParent: "parent_entry_id", RefusedDeletion: "deleted"}[table]
            if said is None or (_storable(said[0]) if isinstance(said[0], str) else said[0]) != getattr(row, kept):
                return False
    return True


async def record(submission: Any, request: SubmittedRequest, reason: str, *logs: type) -> None:
    """Keep a declined transaction, in whatever tables applying it would have
    written -- or in one of the two set aside for the refusals that have
    nowhere to be attributed.

    WHATEVER ITS ID, AND WHOEVER ELSE HAS USED IT. Every row is under the id
    and the sender (`_common`), and is read back to that sender alone
    (`find_kept`), so nothing kept here can be taken for another person's and
    there is never a reason to keep less. Not even when the id was applied for
    somebody else: a save that was applied and then lost with a restored
    backup is sent again by its author, and may find the id gone to whoever
    was quicker.

    `logs` is what `service._writes` says this operation touches; the refused
    tables are paired to it one for one, so nothing here decides a second time
    which properties an operation is about.
    """
    if reason in ELSEWHERE:
        table = UnknownEntry if reason == Refusal.ENTRY_UNKNOWN else TakenId
        submission.session.add(table(**_common(submission, request, reason)))
        # and on, deliberately. These two are kept apart so they can be
        # COUNTED apart -- a workspace collecting them is saying something is
        # wrong. That is no reason to throw away what the user had typed: a
        # write to an entry whose create was refused earlier arrives here, and
        # its text is the only copy anybody has.

    for log in logs:
        kind = find_refused_table(log)
        row = (
            await _record_content(submission, request, reason)
            if kind in REFUSED_CONTENT
            else _property_row(submission, request, reason, kind)
        )
        if row is not None:
            submission.session.add(row)
