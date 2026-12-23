"""What a kept text reads back as, however it came to be kept.

A write can reach the server before the create it depends on, after an outage:
its token is then one the server never issued, so its text is kept whole. The
create lands a moment later, and the token names a real version from then on.
"""

from __future__ import annotations

import random
from uuid import UUID

import pytest
from sqlmodel import col, delete, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from wsfs import models as wsfs
from wsfs import refusals
from wsfs.backend import get_backend
from wsfs.diff import diff_to_delta
from wsfs.minted import mint

from .records import _Client, _student_in  # pyright: ignore[reportPrivateUsage]

STARTER = "print('starter')\n"
MINE = "print('starter')\nprint('my work')\n"


@pytest.fixture
async def me(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
) -> _Client:
    await create_tables_for_models(test_session, WorkspaceSubscription, *wsfs.TABLES)
    return await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)


async def _create_late(me: _Client, entry: UUID, version: UUID, text: str) -> None:
    """The create an earlier write named, landing after it."""
    answer = await me.client.post(
        f"{me.at}/transactions",
        json={
            "op": "create",
            "transaction": str(version),
            "id": str(entry),
            "type": "file",
            "name": f"{entry}.py",
            "content": {"type": "text", "content": text},
        },
        headers=[me.header],
    )
    assert answer.json()["rejected"] is False, answer.text


@pytest.mark.parametrize("draft", [True, False], ids=["draft", "refused"])
async def test_a_text_kept_before_its_file_was_created_is_not_read_back_doubled(me: _Client, draft: bool):
    entry, version = mint(), mint()
    kept, _ = await me.write(entry, version, MINE, draft=draft)
    await _create_late(me, entry, version, STARTER)
    # The next one takes over the only cached text, so `kept` is folded.
    later, _ = await me.write(entry, version, MINE + "# more\n", draft=True, predecessor=str(kept))

    assert await me.text_of(entry, kept) == MINE
    assert await me.text_of(entry, later) == MINE + "# more\n"


async def test_kept_texts_read_back_as_sent_whenever_their_create_lands(me: _Client):
    """Drafts and refusals, chained by `predecessor` or not, before and after
    the create, with text whose UTF-16 and UTF-8 lengths differ."""
    choices = random.Random(20)
    sent: dict[tuple[UUID, UUID], str] = {}
    for _ in range(5):
        entry, version = mint(), mint()
        starter = choices.choice(["", STARTER, "x = 1\n" * 9, "caf\u00e9 \U0001f600\n"])
        text, chain, has_landed = starter, [], False
        for step in range(5):
            if not has_landed and choices.random() < 0.4:
                await _create_late(me, entry, version, starter)
                has_landed = True
            at = choices.randint(0, len(text))
            text = text[:at] + choices.choice([f"line {step}\n", "\U0001f600"]) + text[choices.choice([at, len(text)]) :]
            more = {"predecessor": str(choices.choice(chain))} if chain and choices.random() < 0.75 else {}
            kept, _ = await me.write(entry, version, text, draft=has_landed or choices.random() < 0.7, **more)
            chain.append(kept)
            sent[entry, kept] = text
        if not has_landed:
            await _create_late(me, entry, version, starter)

    wrong = [text for (entry, kept), text in sent.items() if await me.text_of(entry, kept) != text]
    assert not wrong, f"{len(wrong)} of {len(sent)}"


async def test_a_kept_text_diffed_against_a_doubled_reading_still_reads_back(me: _Client, test_session: TestSession):
    """Rows from before `text_of` chose its base by size: the second draft's
    delta was taken against the first one read back doubled."""
    entry, version = mint(), mint()
    first, _ = await me.write(entry, version, MINE, draft=True)
    await _create_late(me, entry, version, STARTER)
    second, _ = await me.write(entry, version, MINE + "# more\n", draft=True, predecessor=str(first))
    row = (await test_session.exec(select(wsfs.RefusedText).where(col(wsfs.RefusedText.transaction) == second))).one()
    row.delta = diff_to_delta(MINE + STARTER, after=MINE + "# more\n")
    test_session.add(row)
    await test_session.exec(delete(wsfs.RefusedTextCache))
    await test_session.commit()

    assert await me.text_of(entry, first) == MINE
    assert await me.text_of(entry, second) == MINE + "# more\n"


async def test_a_kept_text_that_cannot_be_proven_is_not_answered(me: _Client, test_session: TestSession):
    entry, version = await me.create("main.py", STARTER)
    kept, _ = await me.write(entry, version, MINE, draft=True)
    row = (await test_session.exec(select(wsfs.RefusedText).where(col(wsfs.RefusedText.transaction) == kept))).one()
    row.delta = [{"insert": "not at all what was sent"}]
    test_session.add(row)
    await test_session.exec(delete(wsfs.RefusedTextCache))
    await test_session.commit()

    with pytest.raises(refusals.DamagedText):
        await refusals.text_of(test_session, get_backend().schema.text, row)
