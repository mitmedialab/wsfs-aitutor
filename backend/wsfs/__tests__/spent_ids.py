"""Whose an id is, once it is spent.

Whoever spent it first has it, whether what they sent became what the file
says or was kept beside it. Everybody in a workspace hears the ids of what was
applied, and a snapshot names the ones that were kept, so a classmate can send
anything under either. They are refused, and nothing they sent is kept under
it: the id reads back as what its owner sent, and its owner's own request,
sent again, is answered as it was.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

import pytest
from sqlmodel import col, select

from conftest import TestSession
from database.models.user import User
from database.root import db
from wsfs.contract import (
    Acknowledgment,
    Create,
    Refusal,
    Rejection,
    Rename,
    Save,
    SubmittedRequest,
    TextBody,
    Versions,
    Write,
)
from wsfs.minted import mint
from wsfs.models import REFUSED_LOGS, TakenId, Type
from wsfs.reconstruct import reconstruct_filesystem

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


async def _seen(world: World, **versions: UUID) -> tuple[Any, ...]:
    """What a snapshot naming these versions of the file reads back as."""
    async with db.session() as session:
        [found] = await reconstruct_filesystem(
            session, world.backend.schema.text, world.workspace, [Versions(id=world.entry, **versions)]
        )
    return found.name, getattr(found.content, "content", None), found.unresolved_versions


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
@pytest.mark.parametrize("sends", ["a save", "a draft", "a save of another file", "a write of another file"])
async def test_a_snapshot_says_what_its_author_saw_whatever_a_classmate_sends_under_its_ids(
    world: World, classmate: UUID, sends: str, may_write: bool
):
    mine = await _save_kept_beside(world)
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
    else:
        other = await _another_file(world)
        forged = (
            mine.model_copy(update={"content": "forged\n", "id": other})
            if sends == "a save of another file"
            else Write(transaction=mine.transaction, id=other, content_version=mint(), content=TextBody(content="forged\n"))
        )
    for _ in range(2):
        answer = await world.submit(forged, user=classmate, writable=may_write)
        assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
        assert await _seen(world, content_version=mine.transaction) == before
        assert await world.read_version(mine.transaction) == "mine\n"

    # That they tried is written down. What they sent is nowhere under the id.
    assert await _kept_under(mine.transaction) == {"RefusedText": {world.user}, "TakenId": {classmate}}


async def test_a_name_that_was_refused_reads_back_as_its_author_asked_for_it(world: World, classmate: UUID):
    """Not only text. A snapshot names a rename that was refused, too."""
    first = await world.create_file("one\n")
    renamed = Rename(transaction=mint(), id=world.entry, name="second.py", name_version=first)
    assert isinstance(await world.submit(renamed), Acknowledgment)
    late = Rename(transaction=mint(), id=world.entry, name="mine.py", name_version=first)
    assert isinstance(await world.submit(late), Rejection)
    before = await _seen(world, name_version=late.transaction)
    assert before == ("mine.py", None, [])

    forged = late.model_copy(update={"name": "forged.py", "name_version": renamed.transaction})
    answer = await world.submit(forged, user=classmate)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await _seen(world, name_version=late.transaction) == before
    assert await _kept_under(late.transaction) == {"RefusedName": {world.user}, "TakenId": {classmate}}
    async with db.session() as session:
        assert (await world.backend.schema.tree.node(session, world.workspace, world.entry)).name == "second.py"  # pyright: ignore[reportOptionalMemberAccess]


@pytest.mark.parametrize(
    "sends", ["a draft", "a draft, who may only read", "a save of another file", "the save", "a write of another file"]
)
async def test_a_save_that_was_applied_is_answered_so_again_whatever_a_classmate_sent_under_its_id(
    world: World, classmate: UUID, sends: str
):
    """The answer was lost, and everybody in the workspace heard the id."""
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
            save.model_copy(update={"id": other})
            if sends == "a save of another file"
            else Write(transaction=save.transaction, id=other, content_version=mint(), content=TextBody(content="forged\n"))
        )
    answer = await world.submit(forged, user=classmate, writable="only read" not in sends)
    assert isinstance(answer, Rejection) and answer.reason == Refusal.ID_TAKEN, answer
    assert await _kept_under(save.transaction) == {"TakenId": {classmate}}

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
    assert await _kept_under(create.transaction) == {"TakenId": {classmate}}


async def test_an_id_its_owner_spends_again_on_another_file_still_reads_back_for_the_first(world: World):
    """A client that mints badly loses nothing by it: each file's row is its own."""
    mine = await _save_kept_beside(world)
    other = await _another_file(world)
    answer = await world.submit(mine.model_copy(update={"id": other, "content": "elsewhere\n"}))
    assert isinstance(answer, (Acknowledgment, Rejection))
    assert await _seen(world, content_version=mine.transaction) == (None, "mine\n", [])
