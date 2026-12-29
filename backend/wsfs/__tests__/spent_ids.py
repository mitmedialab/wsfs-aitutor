"""What an id is spent on, and what it reads back as, to whom (`wsfs.spent`).

Everybody in a workspace hears the ids of what was applied, and a snapshot
names the ones that were kept, so a classmate can send anything under either.
Whatever they send is theirs: applied, if nothing was under the id, or kept
under the id and them. It is never what the id reads back as to anybody else,
and nothing anybody sent is dropped for it.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest
from sqlmodel import col, select

from conftest import TestSession
from database.models.user import User
from database.root import db
from database.models.course import Course
from database.models.workspace import Workspace
from fastapi import HTTPException

from wsfs import history, records, refusals
from wsfs.contract import (
    Acknowledgment,
    BinaryBody,
    Create,
    InitializeRequest,
    Refusal,
    Rejection,
    Rename,
    Save,
    SeenEntry,
    Snapshot,
    SubmittedRequest,
    TextBody,
    Versions,
    Write,
)
from wsfs.main import initialize_within, is_blob_referenced
from wsfs.minted import mint
from wsfs.models import REFUSED_LOGS, LooseBlob, RefusedBlob, RefusedText, TakenId, Type
from wsfs.reconstruct import reconstruct_filesystem
from wsfs.resolve import resolve_content
from wsfs.spent import Reader

from .open_files import Browser, World, world  # noqa: F401  # pyright: ignore[reportUnusedImport]


@pytest.fixture
async def classmate(test_session: TestSession) -> UUID:
    return (await User(email=f"classmate-{mint().hex}@example.edu").create(test_session)).id


async def _another_file(world: World) -> UUID:
    entry = mint()
    answer = await world.submit(
        Create(transaction=mint(), id=entry, type=Type.FILE, name=f"{entry}.py", content=TextBody(content="x\n"))
    )
    assert isinstance(answer, Acknowledgment), answer
    return entry


async def _seen(world: World, reader: Reader | UUID | None = None, **versions: UUID) -> tuple[Any, ...]:
    """What these versions of the file read back as: to the file's author
    unless somebody else is named, or as a snapshot is read."""
    if not isinstance(reader, Reader):
        reader = Reader(user=reader or world.user)
    async with db.session() as session:
        [found] = await reconstruct_filesystem(
            session, world.backend.schema.text, world.workspace, [Versions(id=world.entry, **versions)], reader
        )
    return found.name, getattr(found.content, "content", None), found.unresolved_versions


async def _on_screen(world: World, content_version: UUID) -> SeenEntry:
    async with db.session() as session:
        node = await world.backend.schema.tree.node(session, world.workspace, world.entry)
        assert node is not None
    return SeenEntry(
        id=world.entry,
        name_version=node.name_version,
        parent_version=node.parent_version,
        deleted_version=node.deleted_version,
        content_version=content_version,
    )


async def _take_snapshot(world: World, content_version: UUID, *, user: UUID | None = None) -> UUID:
    """A snapshot that has the file at this version of its text, which may not
    be here yet."""
    taken = mint()
    seen = await _on_screen(world, content_version)
    answer = await world.submit(Snapshot(transaction=taken, id=taken, entries=[seen]), user=user)
    assert isinstance(answer, Acknowledgment), answer
    return taken


async def _seen_in(world: World, snapshot: UUID) -> tuple[str | None, list[str]]:
    """The file's text as a snapshot has it, and what of it isn't here."""
    async with db.session() as session:
        past = await records.workspace_at(session, world.backend.schema.tree, world.workspace, snapshot)
        assert past is not None
        [found] = await reconstruct_filesystem(
            session, world.backend.schema.text, world.workspace, [past.files()[world.entry]], past.reader
        )
    return getattr(found.content, "content", None), found.unresolved_versions


async def _kept_under(transaction: UUID) -> dict[str, set[UUID]]:
    """Who has a row under this id, in each table that keeps what was refused."""
    async with db.session() as session:
        found: dict[str, set[UUID]] = {}
        for table in (*REFUSED_LOGS, TakenId):
            senders = set(await session.exec(select(table.user_id).where(col(table.transaction) == transaction)))
            if senders:
                found[table.__name__] = senders
        return found


async def _save_kept_beside(world: World) -> Save:
    """A save by somebody behind: kept, and named by their snapshot from then on."""
    first = await world.create_file("one\n")
    _ = await Browser(world).open()
    world.host.acts = False
    _ = await world.write("one\ntwo\n")
    mine = Save(transaction=mint(), id=world.entry, document=first, content_version=first, content="mine\n", update="AAA=")
    answer = await world.submit(mine)
    assert isinstance(answer, Acknowledgment) and answer.draft, answer
    return mine


@pytest.mark.parametrize("may_write", [True, False], ids=["a writer", "a reader"])
@pytest.mark.parametrize(
    "sends", ["a save", "a draft", "a save of another file", "a write of another file", "a write that is right"]
)
async def test_a_snapshot_says_what_its_author_saw_whatever_a_classmate_sends_under_its_ids(
    world: World, classmate: UUID, sends: str, may_write: bool
):
    mine = await _save_kept_beside(world)
    snapshot = await _take_snapshot(world, mine.transaction)
    before = await _seen(world, content_version=mine.transaction)
    assert before == (None, "mine\n", [])

    forged: SubmittedRequest
    if sends == "a save":
        forged = mine.model_copy(update={"content": "forged\n"})
    elif sends == "a draft":
        forged = Write(
            transaction=mine.transaction,
            id=world.entry,
            content_version=mine.content_version,
            content=TextBody(content="forged\n"),
            draft=True,
        )
    elif sends == "a write that is right":
        forged = Write(
            transaction=mine.transaction,
            id=world.entry,
            content_version=(await world.read())[0],
            content=TextBody(content="forged\n"),
        )
    else:
        other = await _another_file(world)
        forged = (
            mine.model_copy(update={"content": "forged\n", "id": other})
            if sends == "a save of another file"
            else Write(transaction=mine.transaction, id=other, content_version=mint(), content=TextBody(content="forged\n"))
        )
    is_applied = sends == "a write that is right" and may_write
    for _ in range(2):
        answer = await world.submit(forged, user=classmate, writable=may_write)
        assert isinstance(answer, Acknowledgment) or answer.reason != Refusal.ID_TAKEN, answer
        assert await _seen(world, content_version=mine.transaction) == before
        assert await _seen_in(world, snapshot) == ("mine\n", [])
        assert await world.read_version(mine.transaction) == "mine\n"

    # What they sent is theirs, under the id and them: nothing is dropped.
    kept = await _kept_under(mine.transaction)
    assert kept == {"RefusedText": {world.user} if is_applied else {world.user, classmate}}, kept
    if "another file" not in sends:
        assert await world.read_version(mine.transaction, user=classmate) == "forged\n"
    assert (await world.text() == "forged\n") is is_applied

    # And the author's own, sent again, is answered as it can be: kept, as it was.
    again = await world.submit(mine)
    if is_applied:
        assert isinstance(again, Rejection) and again.reason == Refusal.ID_TAKEN, again
    else:
        assert isinstance(again, Acknowledgment) and again.draft, again
    assert await _seen_in(world, snapshot) == ("mine\n", [])
    assert await world.read_version(mine.transaction) == "mine\n"


async def test_a_name_that_was_refused_reads_back_as_its_author_asked_for_it(world: World, classmate: UUID):
    """Not only text. A snapshot names a rename that was refused, too. A
    classmate who may rename the file can do it under that id, and it is
    their rename."""
    first = await world.create_file("one\n")
    renamed = Rename(transaction=mint(), id=world.entry, name="second.py", name_version=first)
    assert isinstance(await world.submit(renamed), Acknowledgment)
    late = Rename(transaction=mint(), id=world.entry, name="mine.py", name_version=first)
    assert isinstance(await world.submit(late), Rejection)
    before = await _seen(world, name_version=late.transaction)
    assert before == ("mine.py", None, [])

    forged = late.model_copy(update={"name": "forged.py", "name_version": renamed.transaction})
    answer = await world.submit(forged, user=classmate)
    assert isinstance(answer, Acknowledgment), answer
    assert await _seen(world, name_version=late.transaction) == before
    assert await _seen(world, classmate, name_version=late.transaction) == ("forged.py", None, [])
    assert await _kept_under(late.transaction) == {"RefusedName": {world.user}}

    again = await world.submit(late)
    assert isinstance(again, Rejection) and again.reason == Refusal.ID_TAKEN, again
    assert await _seen(world, name_version=late.transaction) == before


@pytest.mark.parametrize(
    "sends", ["a draft", "a draft, who may only read", "a save of another file", "the save", "a write of another file"]
)
async def test_a_save_that_was_applied_is_answered_so_again_whatever_a_classmate_sent_under_its_id(
    world: World, classmate: UUID, sends: str
):
    """The answer was lost, and everybody in the workspace heard the id. What
    a classmate sends under it is refused, and kept for them."""
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("mine\n")
    save = ada.capture()
    answer = await world.submit(save)
    assert isinstance(answer, Acknowledgment) and not answer.draft, answer
    said = await world.read()

    forged: SubmittedRequest
    if sends.startswith("a draft"):
        forged = Write(
            transaction=save.transaction,
            id=world.entry,
            content_version=save.transaction,
            content=TextBody(content="forged\n"),
            draft=True,
        )
    elif sends == "the save":
        forged = save.model_copy(update={"content": "forged\n"})
    else:
        other = await _another_file(world)
        forged = (
            save.model_copy(update={"id": other, "content": "forged\n"})
            if sends == "a save of another file"
            else Write(transaction=save.transaction, id=other, content_version=mint(), content=TextBody(content="forged\n"))
        )
    for _ in range(2):
        answer = await world.submit(forged, user=classmate, writable="only read" not in sends)
        assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await _kept_under(save.transaction) == {"TakenId": {classmate}, "RefusedText": {classmate}}
    if "another file" not in sends:
        assert await world.read_version(save.transaction, user=classmate) == "forged\n"
    assert await world.read_version(save.transaction) == save.content

    again = await world.submit(save)
    assert isinstance(again, Acknowledgment) and not again.draft, again
    assert await world.read() == said


async def test_a_file_that_was_made_is_answered_so_again_whatever_a_classmate_sent_under_its_id(
    world: World, classmate: UUID
):
    entry = mint()
    create = Create(transaction=mint(), id=entry, type=Type.FILE, name=f"{entry}.py", content=TextBody(content="mine\n"))
    assert isinstance(await world.submit(create), Acknowledgment)

    forged = Write(transaction=create.transaction, id=entry, content_version=create.transaction, content=TextBody(content="x"), draft=True)
    answer = await world.submit(forged, user=classmate)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    for sender in (classmate, None):
        again = await world.submit(create, user=sender)
        assert isinstance(again, Acknowledgment if sender is None else Rejection), (sender, again)
    kept = await _kept_under(create.transaction)
    assert kept.pop("TakenId") == {classmate}
    assert kept and all(senders == {classmate} for senders in kept.values()), kept


async def test_an_id_its_owner_spends_again_on_another_file_still_reads_back_for_the_first(world: World):
    """A client that mints badly loses nothing by it: each file's row is its own."""
    mine = await _save_kept_beside(world)
    other = await _another_file(world)
    answer = await world.submit(mine.model_copy(update={"id": other, "content": "elsewhere\n"}))
    assert isinstance(answer, (Acknowledgment, Rejection))
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])


# -- by every way in, and before anything is under the id --


async def _initialize(world: World, user: UUID, outbox: list[SubmittedRequest], writable: bool) -> Any:
    async with world.backend.registry.visit(world.workspace) as controller:
        return await controller.submit(
            lambda: initialize_within(world.backend, controller, user, InitializeRequest(outbox=outbox), writable)
        )


@pytest.mark.parametrize("may_write", [True, False], ids=["a writer", "a reader"])
async def test_a_request_that_is_never_judged_is_kept_under_its_sender_whoever_s_snapshot_names_its_id(
    world: World, classmate: UUID, may_write: bool
):
    """An outbox whose create is refused has all that names its file refused
    unjudged, and kept: for whoever sent it, and read back to them alone."""
    mine = await _save_kept_beside(world)
    bait = Create(transaction=mint(), id=world.entry, type=Type.FILE, name="x.py", content=TextBody(content="x"))
    forged = mine.model_copy(update={"content": "forged\n"})
    answer = await _initialize(world, classmate, [bait, forged], may_write)
    assert mine.transaction in {one.transaction for one in answer.rejected_transactions}
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])
    assert await world.read_version(mine.transaction) == "mine\n"
    assert await world.read_version(mine.transaction, user=classmate) == "forged\n"
    assert (await _kept_under(mine.transaction))["RefusedText"] == {world.user, classmate}


async def test_bytes_that_are_another_workspace_s_are_not_had_by_naming_them_under_any_id(
    world: World, classmate: UUID, test_session: TestSession
):
    mine = await _save_kept_beside(world)
    course = await Course(name="another", description="").create(test_session)
    other = await Workspace(kind="memory", name="another", user_id=classmate, course_id=course.id).create(test_session)
    digest = "ab" * 32
    async with db.session() as session:
        session.add(LooseBlob(workspace_id=other.id, user_id=classmate, hash=digest, purpose="file", size=3, mime=""))
        await session.commit()
    sent = 0
    for transaction in (mine.transaction, mint()):
        for may_write in (False, True):
            forged = Write(
                transaction=transaction,
                id=world.entry,
                content_version=mint(),
                content=BinaryBody(hash=digest, size=3, mime="image/png"),
            )
            answer = await world.submit(forged, user=classmate, writable=may_write)
            assert isinstance(answer, Rejection), answer
            # Behind a create that is refused, it is refused without being judged, and kept.
            unmade = mint()
            bait = Create(transaction=mint(), id=unmade, type=Type.FILE, name="no/such.png", content=TextBody(content="x"))
            behind = forged.model_copy(update={"transaction": mint(), "id": unmade})
            answer = await _initialize(world, classmate, [bait, behind], may_write)
            assert behind.transaction in {one.transaction for one in answer.rejected_transactions}
            sent += 2
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])
    async with db.session() as session:
        assert not await is_blob_referenced(session, world.workspace, digest)
        kept = (await session.exec(select(RefusedBlob.reason).where(col(RefusedBlob.hash) == digest))).all()
    assert len(kept) == sent, "each is kept"
    assert set(kept) == {Refusal.BYTES_NEVER_STORED}, "and none makes the bytes this workspace's"


@pytest.mark.parametrize("may_write", [True, False], ids=["a writer", "a reader"])
async def test_a_version_that_a_snapshot_names_before_it_arrives_is_never_a_classmate_s(
    world: World, classmate: UUID, may_write: bool
):
    """A snapshot may reach the server before the save it names. Everybody who
    can read it has the id then, and nothing is under it. Whatever a classmate
    has applied or kept under it meanwhile, the snapshot does not say so, and
    the save is applied or kept when it comes."""
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("mine\n")
    save = ada.capture()
    snapshot = await _take_snapshot(world, save.transaction)
    assert await _seen_in(world, snapshot) == (None, ["content_version"])

    kept = Write(
        transaction=save.transaction, id=world.entry, content_version=mint(), content=TextBody(content="forged\n"), draft=True
    )
    applied = kept.model_copy(update={"draft": False, "content_version": (await world.read())[0]})
    for request in (kept, kept.model_copy(update={"id": await _another_file(world)}), applied):
        _ = await world.submit(request, user=classmate, writable=may_write)
        assert await _seen_in(world, snapshot) == (None, ["content_version"])

    answer = await world.submit(save)
    if may_write:
        assert await world.text() == "forged\n"
        assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    else:
        assert isinstance(answer, Acknowledgment), answer
    assert await _seen_in(world, snapshot) == (save.content, [])
    assert await world.read_version(save.transaction) == save.content
    assert world.user in (await _kept_under(save.transaction)).get("RefusedText", set()) or await world.text() == save.content


async def test_a_save_whose_id_a_classmate_s_snapshot_named_first_is_its_author_s_all_the_same(
    world: World, classmate: UUID
):
    """Naming an id reserves nothing. A save was applied, and went with a
    backup that was restored. A classmate who had seen it sends a snapshot that
    names it. Then its author's page sends it again."""
    _ = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("mine\n")
    save = ada.capture()
    theirs = await _take_snapshot(world, save.transaction, user=classmate)

    answer = await world.submit(save)
    assert isinstance(answer, Acknowledgment) and not answer.draft, answer
    assert await world.text() == save.content
    assert await world.read_version(save.transaction) == save.content
    assert await _kept_under(save.transaction) == {}
    # Their snapshot got here before the version did: it is not said to have seen it.
    assert await _seen_in(world, theirs) == (None, ["content_version"])


async def test_a_save_under_an_id_that_was_applied_for_a_classmate_is_kept_for_its_author(
    world: World, classmate: UUID
):
    """However the two came to have one id. The author's text is kept under
    the id and them, and reads back to them by it."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("mine\n")
    save = ada.capture()
    theirs = Write(transaction=save.transaction, id=world.entry, content_version=first, content=TextBody(content="theirs\n"))
    assert isinstance(await world.submit(theirs, user=classmate), Acknowledgment)

    for _ in range(2):
        answer = await world.submit(save)
        assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await world.text() == "theirs\n"
    assert await world.read_version(save.transaction) == save.content
    assert await world.read_version(save.transaction, user=classmate) == "theirs\n"
    # It is the version the file is at, and a page reads what the file says by it: to everybody the same.
    assert (await world.read())[0] == save.transaction
    for reads in (world.user, classmate):
        assert await world.read_version(save.transaction, user=reads, beside=False) == "theirs\n"
    assert await _seen(world, content_version=save.transaction) == (None, save.content, [])
    assert await _seen(world, classmate, content_version=save.transaction) == (None, "theirs\n", [])
    assert await _seen(world, Reader(), content_version=save.transaction) == (None, "theirs\n", [])
    assert await _kept_under(save.transaction) == {"RefusedText": {world.user}, "TakenId": {world.user}}
    async with db.session() as session:
        rows = (await session.exec(select(RefusedText).where(col(RefusedText.transaction) == save.transaction))).all()
    assert len(rows) == 1, "the same text, sent again, is kept once"


async def test_a_history_lists_what_its_reader_had_kept_under_an_id_that_was_applied_for_a_classmate(
    world: World, classmate: UUID
):
    """It is in no version, so it is not left out for the version that has
    its id. Each row that was kept says which row keeps it, and reads as that
    whichever page of the history it is on, and to nobody else."""
    first = await world.create_file("one\n")
    ada = await Browser(world).open()
    ada.type("mine\n")
    save = ada.capture()
    theirs = Write(transaction=save.transaction, id=world.entry, content_version=first, content=TextBody(content="theirs\n"))
    assert isinstance(await world.submit(theirs, user=classmate), Acknowledgment)
    assert isinstance(await world.submit(save), Rejection)

    listed, before = [], None
    async with db.session() as session:
        while True:  # a row to a page: the two that share the id are never on one
            page, more = await history.of_entry(session, world.workspace, world.entry, world.user, before, 1)
            listed += page
            if not more:
                break
            before = page[-1].at.accepted_at
        under = [one for one in listed if one.transaction == save.transaction]
        assert sorted((one.standing.value, one.kept is None) for one in under) == [("applied", True), ("refused", False)], under
        [mine] = [one for one in under if one.kept is not None]
        row = await resolve_content(world.backend.schema, session, world.workspace, world.entry, None, world.user, kept=mine.kept)
        assert await refusals.text_of(session, world.backend.schema.text, row) == save.content
        with pytest.raises(HTTPException):
            _ = await resolve_content(world.backend.schema, session, world.workspace, world.entry, None, classmate, kept=mine.kept)
        theirs_listed, _ = await history.of_entry(session, world.workspace, world.entry, classmate, None, 100)
    assert all(one.kept is None for one in theirs_listed), "nobody is shown what somebody else had kept"


async def test_what_was_kept_under_an_id_is_what_it_says_whatever_its_author_sends_under_it_later(world: World):
    """A snapshot says what was on screen then. Its author can't have it say
    something else afterwards either, and what they send is kept all the same."""
    mine = await _save_kept_beside(world)
    draft = Write(
        transaction=mine.transaction,
        id=world.entry,
        content_version=mine.content_version,
        content=TextBody(content="rewritten\n"),
        draft=True,
    )
    answer = await world.submit(draft)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])
    assert await world.read_version(mine.transaction) == "mine\n"
    assert (Refusal.ID_TAKEN, "rewritten\n") in await world.beside()
    refused = draft.model_copy(update={"draft": False, "content_version": mint()})
    assert isinstance(await world.submit(refused), Rejection)
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])


async def test_a_row_that_somebody_else_has_under_an_id_is_read_back_to_them_alone(world: World, classmate: UUID):
    """Whatever way such a row came to be there, and though it is the older."""
    mine = await _save_kept_beside(world)
    async with db.session() as session:
        [row] = (await session.exec(select(RefusedText).where(col(RefusedText.transaction) == mine.transaction))).all()
        stray = RefusedText.model_validate(
            row.model_dump(exclude={"id"})
            | {"user_id": classmate, "delta": [{"insert": "forged\n"}], "basis": None, "size": 7}
        )
        stray.timestamp = row.timestamp.replace(year=row.timestamp.year - 1)
        session.add(stray)
        await session.commit()
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])
    assert await world.read_version(mine.transaction) == "mine\n"
    assert await _seen(world, Reader(), content_version=mine.transaction) == (None, None, ["content_version"])


async def test_a_snapshot_s_own_id_is_whoever_recorded_it_s(world: World, classmate: UUID):
    """A snapshot's id is read by everybody in its workspace. A classmate who
    sends one under it is not told that theirs is recorded, and the first says
    what it said."""
    mine = await _save_kept_beside(world)
    snapshot = await _take_snapshot(world, mine.transaction)
    theirs = Snapshot(transaction=snapshot, id=snapshot, entries=[await _on_screen(world, (await world.read())[0])])
    answer = await world.submit(theirs, user=classmate)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await _seen_in(world, snapshot) == ("mine\n", [])
    async with db.session() as session:
        past = await records.workspace_at(session, world.backend.schema.tree, world.workspace, snapshot)
    assert past is not None and past.user_id == world.user
    again = Snapshot(transaction=snapshot, id=snapshot, entries=[await _on_screen(world, mine.transaction)])
    assert isinstance(await world.submit(again), Acknowledgment)


async def test_the_route_reads_a_snapshot_as_of_its_moment_and_its_taker_s_own_only_to_them(
    world: World, classmate: UUID
):
    """`POST /reconstruction` is asked of a snapshot. A version that a classmate
    had applied afterwards under an id it names is not what it says, to
    anybody, and what its taker had kept is read by its taker alone."""
    from wsfs.contract import ReconstructionRequest
    from wsfs.main import reconstruct_entries

    async def read(snapshot: UUID, version: UUID, user: UUID) -> tuple[str | None, list[str]]:
        asked = ReconstructionRequest(snapshot=snapshot, entries=[Versions(id=world.entry, content_version=version)])
        [found] = (await reconstruct_entries(world.workspace, asked, user, world.backend)).entries
        return getattr(found.content, "content", None), found.unresolved_versions

    mine = await _save_kept_beside(world)
    kept = await _take_snapshot(world, mine.transaction)
    assert await read(kept, mine.transaction, world.user) == ("mine\n", [])
    assert await read(kept, mine.transaction, classmate) == (None, ["content_version"])

    on_its_way = mint()
    early = await _take_snapshot(world, on_its_way)
    forged = Write(transaction=on_its_way, id=world.entry, content_version=(await world.read())[0], content=TextBody(content="forged\n"))
    assert isinstance(await world.submit(forged, user=classmate), Acknowledgment)
    for reads in (world.user, classmate):
        assert await read(early, on_its_way, reads) == (None, ["content_version"])
    with pytest.raises(HTTPException):
        _ = await read(mint(), on_its_way, world.user)
