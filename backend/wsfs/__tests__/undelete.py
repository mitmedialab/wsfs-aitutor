"""Bringing back what was deleted, through the route a client uses.

The database never lost it: a deletion is a row, and so is its undoing. What
is checked here is that everything comes back with it, that nothing there now
is written over, and that the log says who did it.
"""

from uuid import UUID

from sqlmodel import col, select

from conftest import (
    TestClient,
    TestSession,
    TestStudent,
    TestStudentHeader,
    TestWorkspace,
)
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.management import create_tables_for_models
from routes import filesystems
from routes.__tests__.filesystems import a_course, someone, tables
from wsfs import main
from wsfs import models as wsfs
from wsfs import place as placing
from wsfs.__tests__.records import _Client, _student_in  # pyright: ignore[reportPrivateUsage]
from wsfs.backend import get_backend
from wsfs.contract import Refusal
from wsfs.minted import mint


class _Workspace(_Client):
    """A workspace whose entries are made, deleted and brought back by path."""

    session: TestSession
    workspace: UUID

    async def paths(self) -> dict[str, UUID]:
        nodes = await get_backend().schema.tree.nodes(self.session, self.workspace)
        return {placing.join_path(path): node.id for path, node in placing.held_paths(nodes).items()}

    async def accept(self, **request: object) -> UUID:
        transaction, answer = await self.submit(**request)
        assert answer["rejected"] is False, answer
        return transaction

    async def folder(self, name: str, parent: UUID | None = None) -> UUID:
        entry = mint()
        await self.accept(op="create", id=str(entry), type="folder", name=name, parent=parent and str(parent), content=None)
        return entry

    async def file(self, name: str, parent: UUID | None = None, text: str = "x") -> UUID:
        entry = mint()
        await self.accept(
            op="create", id=str(entry), type="file", name=name, parent=parent and str(parent),
            content={"type": "text", "content": text},
        )
        return entry

    async def versions(self, entry: UUID) -> dict[str, str | None]:
        nodes = await get_backend().schema.tree.nodes(self.session, self.workspace)
        (node,) = (node for node in nodes if node.id == entry)
        return {
            "name_version": str(node.name_version),
            "parent_version": str(node.parent_version),
            "deleted_version": str(node.deleted_version),
            "content_version": node.content_version and str(node.content_version),
        }

    async def delete(self, entry: UUID) -> UUID:
        return await self.accept(op="delete", id=str(entry), seen_versions=await self.versions(entry))

    async def undelete(self, entry: UUID) -> UUID:
        return await self.accept(op="undelete", id=str(entry))

    async def read(self, entry: UUID) -> str:
        response = await self.client.get(f"{self.at}/entries/{entry}/content", headers=[self.header])
        assert response.status_code == 200, response.text
        return response.text


def _here(session: TestSession, client: TestClient, headers: dict[str, str], workspace: UUID) -> _Workspace:
    (header,) = headers.items()
    here = _Workspace(client, header, workspace)
    here.session, here.workspace = session, workspace
    return here


async def _workspace(
    session: TestSession, client: TestClient, student: TestStudent, header: tuple[str, str], workspace: UUID
) -> _Workspace:
    await create_tables_for_models(session, WorkspaceSubscription, *wsfs.TABLES)
    await _student_in(session, client, student, header, workspace)
    return _here(session, client, dict([header]), workspace)


async def test_a_file_comes_back_as_it_was_and_the_log_says_who_brought_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    src = await here.folder("src")
    main_py = await here.file("main.py", src, "print('a term of work')")
    deleted = await here.delete(main_py)
    assert set(await here.paths()) == {"src"}

    back = await here.undelete(main_py)

    assert await here.paths() == {"src": src, "src/main.py": main_py}
    assert "a term of work" in await here.read(main_py)
    log = (
        await test_session.exec(
            select(wsfs.Deletion).where(col(wsfs.Deletion.entry_id) == main_py).order_by(col(wsfs.Deletion.position))
        )
    ).all()
    assert [(row.id, row.deleted, row.user_id) for row in log][1:] == [
        (deleted, True, test_student.id),
        (back, False, test_student.id),
    ]

    # Sent again, as after a lost answer, and asked for again: neither changes anything.
    _, answer = await here.submit(op="undelete", id=str(main_py), transaction=str(back))
    assert answer["rejected"] is False, answer
    await here.undelete(main_py)
    # And it can be deleted and brought back once more.
    await here.delete(main_py)
    await here.undelete(main_py)
    assert set(await here.paths()) == {"src", "src/main.py"}
    # A deletion's id is not an undelete's.
    _, answer = await here.submit(op="undelete", id=str(main_py), transaction=str(deleted))
    assert answer["rejected"] is True, answer


async def test_a_deletion_from_before_it_came_back_is_told_so(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    main_py = await here.file("main.py")
    seen_first = await here.versions(main_py)
    await here.delete(main_py)
    await here.undelete(main_py)

    _, answer = await here.submit(op="delete", id=str(main_py), seen_versions=seen_first)

    assert (answer["rejected"], answer["reason"]) == (True, Refusal.DELETED_AND_BACK)
    assert set(await here.paths()) == {"main.py"}


async def test_what_is_there_now_is_never_written_over(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    old = await here.file("main.py", text="old")
    await here.delete(old)
    new = await here.file("main.py", text="new")

    await here.undelete(old)

    assert await here.paths() == {"main.py": new, "main (2).py": old}
    assert "new" in await here.read(new) and "old" in await here.read(old)


async def test_a_folder_brings_back_what_went_with_it_and_nothing_else(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    src = await here.folder("src")
    kept, before = await here.file("kept.py", src), await here.file("before.py", src)
    await here.delete(before)
    await here.delete(src)
    assert await here.paths() == {}

    await here.undelete(src)

    assert await here.paths() == {"src": src, "src/kept.py": kept}


async def test_a_file_whose_folder_is_gone_too_comes_back_at_the_top_level(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    src = await here.folder("src")
    deeper = await here.folder("deeper", src)
    lost = await here.file("lost.py", deeper, "lost")
    there = await here.file("lost.py", text="there")
    await here.delete(lost)
    await here.delete(src)

    await here.undelete(lost)

    assert await here.paths() == {"lost.py": there, "lost (2).py": lost}
    # The folder still comes back with what was deleted with it.
    await here.undelete(src)
    assert set(await here.paths()) == {"lost.py", "lost (2).py", "src", "src/deeper"}


async def test_a_folder_deleted_by_the_app_comes_back_whole(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """`wsfs.main.remove`, which the tutor's `delete_file` calls."""
    here = await _workspace(test_session, test_client, test_student, test_student_header, test_workspace.id)
    src = await here.folder("src")
    await here.file("a.py", src)
    await here.file("b.py", await here.folder("deeper", src))
    everything = await here.paths()
    assert await main.remove(workspace=test_workspace.id, path="src", user=test_student.id) is None
    test_session.expire_all()
    assert await here.paths() == {}

    await here.undelete(src)

    assert await here.paths() == everything


async def test_only_somebody_who_may_delete_may_bring_back(test_session: TestSession, test_client: TestClient):
    """A course's files: its staff write them, and its students read them."""
    await tables(test_session)
    course, _, _ = await a_course(test_session)
    _, students = await someone(test_session, (course, "student"))
    _, instructors = await someone(test_session, (course, "instructor"))
    files = await filesystems.ensure_workspace(test_session, "course", course_id=course.id)
    staff, reader = _here(test_session, test_client, instructors, files), _here(test_session, test_client, students, files)
    gone = await staff.file("gone.py")
    await staff.delete(gone)

    _, answer = await reader.submit(op="undelete", id=str(gone))

    assert answer["reason"] == Refusal.READ_ONLY, answer
    assert await staff.paths() == {}
    # The refusal is kept, as one of a deletion is.
    kept = (await test_session.exec(select(wsfs.RefusedDeletion.op, wsfs.RefusedDeletion.deleted))).all()
    assert kept == [("undelete", False)]
    await staff.undelete(gone)
    assert await staff.paths() == {"gone.py": gone}
