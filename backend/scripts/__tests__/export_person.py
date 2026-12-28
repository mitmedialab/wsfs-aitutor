"""Everything kept about one person, as a zip (`scripts/export_person.py`):
every version of their files as the app itself reads it back, their chats,
runs, drafts and pictures, and nothing of anybody else's that they weren't
shown. And no table that leads to a person is forgotten by it."""

import hashlib
import io
import json
import zipfile
from uuid import UUID, uuid4

import pytest
from sqlmodel import SQLModel, select

import main as app  # noqa: F401  (every table there is)
from conftest import TestClient, TestSession
from database.root import Database
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import models as tutor
from llms.tutor.contract import FAILED
from routes.__tests__.filesystems import a_course, someone, tables, work_of
from scripts.export_person import ANYBODYS_IN_THEIR_FILES, SECRET, TABLES_LEFT_OUT, THEIRS, UNDER, export
from utils.base58 import encode_uuid
from wsfs.__tests__.stand_in_host import put_together
from wsfs.backend import get_backend
from wsfs.minted import mint


def test_every_table_that_leads_to_a_person_is_exported_or_says_why_not():
    leads_to = {table: {key.column.table.name for key in table.foreign_keys} for table in SQLModel.metadata.tables.values()}
    about_somebody = {"users"}
    # What says something of a course or an activity is not about whoever is in it.
    while more := {
        table.name
        for table, parents in leads_to.items()
        if table.name not in about_somebody and parents & about_somebody
    }:
        about_somebody |= more

    named = {*THEIRS, *ANYBODYS_IN_THEIR_FILES, *UNDER, *TABLES_LEFT_OUT}
    assert about_somebody - {"users"} == named


@pytest.fixture
async def theirs(test_client: TestClient, test_session: TestSession):
    """A student's shared workspace with some of everything in it, some of it
    a teacher's; and the student's words in the teacher's own workspace."""
    session = test_session
    await tables(session)
    await create_tables_for_models(session, *tutor.TABLES)
    course, activity, _ = await a_course(session)
    student, students = await someone(session, (course, "student"))
    teacher, teachers = await someone(session, (course, "instructor"))
    work, elsewhere = await work_of(session, student, activity), await work_of(session, teacher, activity)
    work.guest_link_hash = "the-hash-of-their-guest-link"
    session.add(work)
    await session.commit()
    at = f"/wsfs/workspaces/{work.id}"
    share = {"workspace_id": encode_uuid(work.id)}
    assert (await test_client.post("/workspace/share", headers=students, json=share)).is_success
    assert (await test_client.post("/workspace/subscribe", headers=teachers, json=share)).is_success

    async def did(headers, op: str, entry: UUID, workspace=work, refused=False, **request) -> str:
        transaction = str(mint())
        body = {"op": op, "transaction": transaction, "id": str(entry)} | request
        answer = await test_client.post(f"/wsfs/workspaces/{workspace.id}/transactions", headers=headers, json=body)
        assert answer.status_code == (409 if refused else 200), answer.text
        return transaction

    def said(text: str):
        return {"type": "text", "content": text}

    async def stored(data: bytes) -> str:
        digest = hashlib.sha256(data).hexdigest()
        answer = await test_client.put(f"{at}/blobs/{digest}", headers=students, content=data)
        assert answer.status_code == 200, answer.text
        return digest

    folder, essay, photo, gone = uuid4(), uuid4(), uuid4(), uuid4()
    await did(students, "create", folder, type="folder", name="week 1", content=None)
    first = await did(students, "create", essay, type="file", name="draft.md", content=said("First."))
    second = await did(students, "write", essay, content_version=first, content=said("First. Sécond 🙂."))
    named = await did(students, "rename", essay, name="essay.md", name_version=first)
    await did(students, "reparent", essay, parent=str(folder), parent_version=first)
    third = await did(teachers, "write", essay, content_version=second, content=said("Sécond 🙂. A teacher's line."))
    await did(students, "write", essay, refused=True, content_version=second, content=said("Refused words."))
    picture = await stored(b"a photo")
    photo_content = {"type": "binary", "hash": picture, "size": 7, "mime": "image/png"}
    await did(students, "create", photo, type="file", name="photo.png", content=photo_content)
    old = await did(students, "create", gone, type="file", name="old.py", content=said("print('old')"))
    as_seen = {part: old for part in ("name_version", "parent_version", "deleted_version", "content_version")}
    await did(students, "delete", gone, seen_versions=as_seen)
    snapshot = str(mint())
    seen = {"id": str(essay), "name_version": named, "parent_version": first, "deleted_version": first, "content_version": third}
    await did(students, "snapshot", UUID(snapshot), transaction=snapshot, entries=[seen])

    for purpose, data in (("board", b"a sketch on their board"), ("document-view", b"what a teacher had on screen")):
        digest = hashlib.sha256(data).hexdigest()
        params = {"purpose": purpose}
        answer = await test_client.put(f"{at}/assets/{digest}", headers=teachers, content=data, params=params)
        assert answer.status_code == 200, answer.text

    for who, where, asked, answered in (
        (student, work, "Why is the sky blue?", "Because of Rayleigh."),
        (student, elsewhere, "What is this file of yours?", "Theirs, not yours."),
        (teacher, work, "Is this student struggling?", "It seems so."),
    ):
        question = tutor.ChatQuestion(id=mint(), workspace_id=where.id, user_id=who.id, text=asked)
        reply = tutor.ChatAnswer(
            message_id=question.id, workspace_id=where.id, user_id=who.id, text=answered, model="m"
        )
        for row in (question, reply, tutor.ChatUsage(answer_id=reply.id, input_tokens=1, output_tokens=1)):
            session.add(row)
            await session.commit()
    return student, students, teacher, at, essay, [first, second, third], picture


async def unzipped(who: str) -> dict[str, bytes]:
    out = io.BytesIO()
    await export(who, out, get_backend().blobs)
    with zipfile.ZipFile(out) as done:
        assert done.testzip() is None
        return {name: done.read(name) for name in done.namelist()}


def lines(data: bytes) -> list[dict]:
    return [json.loads(line) for line in data.splitlines()]


async def test_all_of_a_persons_work_is_in_it(test_client: TestClient, test_db: Database, theirs):
    student, header, teacher, at, essay, versions, picture = theirs
    files = await unzipped(student.email.upper())

    (root,) = {name.split("/files/")[0] for name in files if "/files/" in name}
    now = {name.removeprefix(f"{root}/files/"): data for name, data in files.items() if name.startswith(f"{root}/files/")}
    assert now == {"week 1/essay.md": "Sécond 🙂. A teacher's line.".encode(), "photo.png": b"a photo"}

    history = lines(files[f"{root}/history.jsonl"])
    saves = [line for line in history if line["file"] == str(essay) and line["change"] == "saved"]
    assert [line["version"] for line in saves] == versions
    for line in saves:
        shown = await test_client.get(f"{at}/entries/{essay}/content", headers=header, params={"content": line["version"]})
        assert shown.json()["content"] == line["text"]
    assert [line["by"] for line in saves] == [str(student.id), str(student.id), str(teacher.id)]
    assert [line["path"] for line in saves] == ["draft.md", "draft.md", "week 1/essay.md"]
    assert [line["change"] for line in history if line["path"] == "old.py"][-1] == "deleted"
    assert "print('old')" in [line.get("text") for line in history]

    assert files[f"stored/{picture}.png"] == b"a photo"
    assert [line["text"] for line in lines(files["kept-aside.jsonl"])] == ["Refused words."]
    chats = "".join(data.decode() for name, data in files.items() if name.startswith("chats/"))
    assert "Why is the sky blue?" in chats and "Because of Rayleigh." in chats and "What is this file of yours?" in chats
    assert len(lines(files["rows/wsfs_snapshots.jsonl"])) == 1
    assert len(lines(files["rows/wsfs_chat_usage.jsonl"])) == 2
    assert b"a sketch on their board" in files.values()
    assert "missing.txt" not in files


async def test_a_version_says_where_it_came_from_and_one_that_is_nobodys_names_nobody(theirs):
    student, _, _, _, essay, versions, _ = theirs
    merged = await put_together(essay, "What two people typed at once.")
    files = await unzipped(student.email)
    (history,) = [lines(data) for name, data in files.items() if name.endswith("/history.jsonl")]
    saves = [line for line in history if line["file"] == str(essay) and line["change"] == "saved"]
    assert [(line["version"], line["origin"]) for line in saves] == [*((one, "write") for one in versions), (str(merged), "merge")]
    assert saves[-1]["by"] is None and saves[-1]["text"] == "What two people typed at once."
    (photo,) = [line for line in history if line["change"] == "saved" and "stored" in line]
    assert photo["origin"] == "write"
    assert [line["origin"] for line in lines(files["kept-aside.jsonl"])] == ["write"]


@pytest.mark.parametrize(
    "ended, says",
    [
        ({"cut_short": "stopped"}, "They stopped the tutor here."),
        ({"cut_short": "interrupted"}, "The tutor was cut off here: the server restarted."),
        ({"failure": "overloaded"}, f"The tutor stopped before finishing: {FAILED}"),
        ({}, None),
    ],
)
async def test_a_chat_says_how_an_answer_that_did_not_finish_ended(test_session: TestSession, theirs, ended, says):
    """As the page says it: half an answer reads like a whole bad one."""
    student = theirs[0]
    answer = (await test_session.exec(select(tutor.ChatAnswer).where(tutor.ChatAnswer.text == "Because of Rayleigh."))).one()
    for name, value in ended.items():
        setattr(answer, name, value)
    test_session.add(answer)
    await test_session.commit()
    files = await unzipped(student.email)
    (chat,) = [data.decode() for data in files.values() if b"Because of Rayleigh." in data and b"## Answered" in data]
    after = chat.split("Because of Rayleigh.\n", 1)[1]
    assert after == (f"\n({says})\n" if says else "")


async def test_nothing_of_anybody_elses_is(theirs):
    student, _, teacher, *_ = theirs
    everything = b"\n".join((await unzipped(str(student.id))).values()).decode(errors="replace")

    assert student.email in everything
    for private in (teacher.email, "Is this student struggling?", "It seems so.", "what a teacher had on screen", "the-hash-of-their-guest-link"):
        assert private not in everything
    assert SECRET == {"workspaces": ("guest_link_hash",)}

    # The teacher's has the conversation that is theirs, and none of the student's.
    teachers = b"\n".join((await unzipped(teacher.email)).values()).decode(errors="replace")
    assert "Is this student struggling?" in teachers and "Why is the sky blue?" not in teachers


async def test_bytes_that_are_lost_are_named_and_the_rest_is_there(theirs, monkeypatch):
    student, *_, picture = theirs

    class Lost:
        async def holds(self, digest: str) -> bool:
            return False

    out = io.BytesIO()
    done = await export(student.email, out, Lost())  # type: ignore[arg-type]
    assert done.missing == {picture, hashlib.sha256(b"a sketch on their board").hexdigest()}
    with zipfile.ZipFile(out) as files:
        assert picture in files.read("missing.txt").decode()
        assert any(name.endswith("essay.md") for name in files.namelist())


async def test_nobody_by_that_name_is_said(test_session: TestSession):
    await tables(test_session)
    with pytest.raises(LookupError):
        await export("nobody@example.edu", io.BytesIO())
