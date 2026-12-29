"""Every route the app has, called by people with no business there.

The routes come from the app itself, so a new one fails this test until it is
named here, with a request somebody it is for would make. Each is aimed at one
student's work, activity and course, and asked by nobody, by a student and an
instructor of another course, and by a classmate the work is not shared with:
401 for the first, and some 4xx for the rest. Then somebody it is for makes
the same request, and is let in, so that a refusal is known to be about who
asked. What a guest may reach is in `routes/__tests__/guest_links.py`.

ONE THING IS LET THROUGH ON PURPOSE, and holds here so that a change to it is a
choice (`test_an_answers_token_opens_its_stream_from_anywhere`): a token for an
answer's stream works from any workspace its holder may read, not only the
question's. It is a random secret given to whoever asked.
"""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID, uuid4

import pytest

from conftest import TestClient, TestSession
from database.models.course import Course
from database.models.course_enrollment import CourseRole
from database.models.course_activity import ActivitySlug, CourseActivity, WorkspaceConfig
from database.models.user import User
from database.models.workspace import Workspace
from database.sqlmodel_utils.management import create_tables_for_models
from llms.tutor import models as tutor_models
from routes.__tests__.filesystems import created, someone, tables, work_of
from routes.__tests__.guest_links import NEEDS_NO_SIGN_IN, ZOOM, every_route
from utils.base58 import encode_uuid
from utils.time import now
from wsfs.backend import get_backend
from wsfs.host import name_room

Route = tuple[str, str]

ABOUT_THE_CALLER = {
    ("POST", "/login/logout"),
    ("GET", "/activity/all"),
    ("GET", "/user/info"),
    ("GET", "/workspace/subscribed"),
}
"""Answered to anybody signed in, with what is theirs."""

ANY_STAFF = {("GET", "/admin/check"), ("GET", "/admin/course/list"), ("GET", "/admin/release")}
"""Answered to whoever staffs any course: what is theirs, or nothing of anybody's."""

W = "/wsfs/workspaces/{workspace_id}"


@dataclass(frozen=True)
class Asked:
    """One route, asked about the student's things."""

    url: str
    insider: Any
    """The headers of somebody it is for. None where being let in takes more
    than being the right person: an answer in progress, a token used once."""
    options: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Scene:
    """A student's work in course A, with one of everything in it, and
    somebody of each kind who has no business there, each with work of their own."""

    owner: User
    work: Workspace
    insiders: dict[str, Any]
    outsiders: dict[str, Any]
    own_work: dict[str, Workspace]
    course: Course
    activity: CourseActivity
    another_activity: CourseActivity
    slug: str
    entry: UUID
    seen: dict[str, str]
    snapshot: str
    data: bytes
    digest: str
    message: str
    chat_token: str


async def _activity(session: TestSession, course: Course) -> tuple[CourseActivity, str]:
    activity = await CourseActivity(
        name=f"Event {uuid4().hex[:8]}",
        course_id=course.id,
        released_at=now(),
        workspace_config=WorkspaceConfig(guest_links=True),
    ).create(session)
    slug = f"event-{uuid4().hex[:8]}"
    await ActivitySlug(activity_id=activity.id, slug=slug).create(session)
    return activity, slug


@pytest.fixture
async def scene(test_client: TestClient, test_session: TestSession, monkeypatch: pytest.MonkeyPatch) -> Scene:
    for name, value in ZOOM.items():
        monkeypatch.setenv(name, value)
    session = test_session
    await tables(session)
    await create_tables_for_models(session, *tutor_models.TABLES)
    test_client.cookies.clear()

    ours = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    theirs = await Course(name=f"Course {uuid4().hex}", description="").create(session)
    (activity, slug), (another, _), (elsewhere, _) = [await _activity(session, one) for one in (ours, ours, theirs)]

    owner, owners = await someone(session, (ours, "student"))
    _, staffs = await someone(session, (ours, "instructor"))
    _, admins = await someone(session, platform_admin=True)
    work = await work_of(session, owner, activity)
    outsiders: dict[str, Any] = {}
    own_work: dict[str, Workspace] = {}
    kinds: tuple[tuple[str, Course, CourseRole, CourseActivity], ...] = (
        ("a classmate", ours, "student", activity),
        ("a student elsewhere", theirs, "student", elsewhere),
        ("an instructor elsewhere", theirs, "instructor", elsewhere),
    )
    for who, course, role, at in kinds:
        person, outsiders[who] = await someone(session, (course, role))
        own_work[who] = await work_of(session, person, at)

    async def did(answer) -> dict[str, Any]:
        assert answer.status_code == 200, answer.text
        return answer.json()

    at = f"/wsfs/workspaces/{work.id}"
    entry, snapshot, message = uuid4(), str(uuid4()), str(uuid4())
    creation = created(entry, "mine.py")
    made = creation["transaction"]
    seen = {"id": str(entry), "name_version": made, "parent_version": made, "deleted_version": made, "content_version": made}
    data = b"a picture of mine " + os.urandom(8)
    digest = hashlib.sha256(data).hexdigest()
    for change in (
        creation,
        {"op": "snapshot", "transaction": snapshot, "id": snapshot, "entries": [seen]},
        {
            "op": "execute",
            "transaction": str(uuid4()),
            "id": str(entry),
            "snapshot": snapshot,
            "outputs": [{"text": "what I printed"}],
            "ok": True,
        },
    ):
        await did(await test_client.post(f"{at}/transactions", headers=owners, json=change))
    await did(await test_client.put(f"{at}/assets/{digest}", headers=owners, content=data))
    question = {"message_id": message, "text": "a question of mine"}
    chat = await did(await test_client.post(f"{at}/chat", headers=owners, json=question))

    return Scene(
        owner=owner,
        work=work,
        insiders={"the owner": owners, "their instructor": staffs, "an admin": admins},
        outsiders=outsiders,
        own_work=own_work,
        course=ours,
        activity=activity,
        another_activity=another,
        slug=slug,
        entry=entry,
        seen=seen,
        snapshot=snapshot,
        data=data,
        digest=digest,
        message=message,
        chat_token=chat["token"],
    )


def every_guarded_route(scene: Scene) -> dict[Route, Asked]:
    """A request to each route that is for somebody, about the student's things."""
    owner, staff, admin = scene.insiders.values()
    work, course, activity = (encode_uuid(one.id) for one in (scene.work, scene.course, scene.activity))
    at = f"/wsfs/workspaces/{scene.work.id}"

    def get(url: str, insider: Any, **params: Any) -> Asked:
        return Asked(url, insider, {"params": params} if params else {})

    def post(url: str, insider: Any, **body: Any) -> Asked:
        return Asked(url, insider, {"json": body} if body else {})

    platform = {
        "name": "An LMS",
        "issuer": f"https://{uuid4().hex}.example.edu",
        "client_id": "c",
        "auth_url": "https://lms.example.edu/auth",
        "jwks_url": "https://lms.example.edu/keys",
        "deployments": ["1"],
    }
    nothing = encode_uuid(uuid4())
    return {
        ("GET", "/admin/check"): get("/admin/check", staff),
        ("GET", "/admin/encode"): get("/admin/encode", admin, uuid=str(scene.work.id)),
        ("GET", "/admin/decode"): get("/admin/decode", admin, encoded=work),
        ("POST", "/admin/course/create"): post("/admin/course/create", admin, name=f"Course {uuid4().hex}"),
        ("GET", "/admin/course/list"): get("/admin/course/list", staff),
        ("GET", "/admin/course/tutor-config"): get("/admin/course/tutor-config", staff, course_id=course),
        ("GET", "/admin/for_course"): get("/admin/for_course", staff, course_id_str=course),
        ("POST", "/admin/activity/create"): post("/admin/activity/create", staff, course_id=course, name=uuid4().hex),
        ("POST", "/admin/activity/clone"): post("/admin/activity/clone", staff, activity_id=activity, name=uuid4().hex),
        ("POST", "/admin/activity/associate"): post(
            "/admin/activity/associate", staff, support=encode_uuid(scene.another_activity.id), target=activity
        ),
        ("GET", "/admin/activity/associations"): get("/admin/activity/associations", staff, activity_id_str=activity),
        ("GET", "/admin/activity/update"): get("/admin/activity/update", staff, activity_id_str=activity),
        ("POST", "/admin/activity/block"): post(
            "/admin/activity/block", staff, activity_id=activity, type="role", value="assistant", action="add"
        ),
        ("POST", "/admin/activity/block/batch"): post(
            "/admin/activity/block/batch", staff, activity_id=activity, emails=[f"{uuid4().hex}@example.edu"], action="add"
        ),
        ("GET", "/admin/release"): get("/admin/release", staff, release_local="2027-01-05T09:00", time_zone="UTC"),
        ("GET", "/admin/workspace/config"): get("/admin/workspace/config", staff, activity_id=activity),
        ("POST", "/admin/workspace/config"): post(
            "/admin/workspace/config", staff, activity_id=activity, config={"guest_links": True}
        ),
        ("POST", "/admin/tutor/instructions/preview"): post(
            "/admin/tutor/instructions/preview", staff, activity_id=activity
        ),
        ("POST", "/admin/user/create"): post("/admin/user/create", admin, email=f"{uuid4().hex}@example.edu"),
        ("POST", "/admin/user/enroll"): post(
            "/admin/user/enroll", admin, user_id=encode_uuid(scene.owner.id), course_id=course, role="student"
        ),
        ("POST", "/admin/fs/starter_files"): post(
            "/admin/fs/starter_files", staff, activity_id=activity, starter_files={}
        ),
        ("GET", "/admin/fs/starter_files"): get("/admin/fs/starter_files", staff, activity_id=activity),
        ("GET", "/admin/agent/tokens"): get("/admin/agent/tokens", admin),
        ("POST", "/admin/agent/token"): post("/admin/agent/token", admin, name="an agent", days=1),
        ("POST", "/admin/agent/token/revoke"): post("/admin/agent/token/revoke", admin, id=nothing),
        ("GET", "/admin/lti"): get("/admin/lti", admin),
        ("POST", "/admin/lti/platform"): post("/admin/lti/platform", admin, **platform),
        ("DELETE", "/admin/lti/platform"): get("/admin/lti/platform", admin, id=nothing),
        ("POST", "/admin/lti/context"): post("/admin/lti/context", admin, id=nothing),
        ("GET", "/call/token"): get("/call/token", owner, workspace=work),
        ("GET", "/collaboration/token"): get("/collaboration/token", owner, room=name_room(scene.entry, scene.entry)),
        # For the documents' host alone, whoever asks.
        ("GET", "/internal/documents/waiting"): get("/internal/documents/waiting", None),
        ("GET", "/internal/documents/{entry_id}/{name}"): get(f"/internal/documents/{scene.entry}/{scene.entry}", None),
        ("PUT", "/internal/documents/{entry_id}/{name}"): Asked(
            f"/internal/documents/{scene.entry}/{scene.entry}", None, {"json": {}}
        ),
        ("POST", "/internal/merge"): Asked("/internal/merge", None, {"json": {}}),
        ("GET", "/workspace/"): get("/workspace/", owner, workspace_id=work),
        ("POST", "/workspace/share"): post("/workspace/share", owner, workspace_id=work),
        ("POST", "/workspace/subscribe"): post("/workspace/subscribe", staff, workspace_id=work),
        ("POST", "/workspace/set-readonly"): post("/workspace/set-readonly", owner, workspace_id=work, readonly=False),
        ("GET", "/workspace/default"): get("/workspace/default", owner, slug_or_activity_id=scene.slug),
        ("GET", "/workspace/default/owner"): get(
            "/workspace/default/owner", owner, owner=encode_uuid(scene.owner.id), slug_or_activity_id=scene.slug
        ),
        ("GET", "/workspace/files"): get(
            "/workspace/files", staff, kind="tutor", activity=scene.slug, user=encode_uuid(scene.owner.id)
        ),
        ("GET", "/workspace/guest-link"): get("/workspace/guest-link", owner, workspace_id=work),
        ("POST", "/workspace/guest-link"): post("/workspace/guest-link", owner, workspace_id=work),
        ("DELETE", "/workspace/guest-link"): get("/workspace/guest-link", owner, workspace_id=work),
        ("POST", f"{W}/initialize"): post(f"{at}/initialize", owner, outbox=[]),
        ("POST", f"{W}/transactions"): post(f"{at}/transactions", owner, **created(uuid4(), "new.py")),
        ("POST", f"{W}/files"): post(f"{at}/files", owner, files={"placed.txt": "x"}),
        ("PUT", f"{W}/blobs/{{digest}}"): Asked(f"{at}/blobs/{scene.digest}", owner, {"content": scene.data}),
        ("PUT", f"{W}/assets/{{digest}}"): Asked(f"{at}/assets/{scene.digest}", owner, {"content": scene.data}),
        ("GET", f"{W}/blobs/{{digest}}"): get(f"{at}/blobs/{scene.digest}", owner),
        ("GET", f"{W}/entries/{{entry_id}}/content"): get(f"{at}/entries/{scene.entry}/content", owner),
        ("GET", f"{W}/entries/{{entry_id}}/history"): get(f"{at}/entries/{scene.entry}/history", owner),
        ("GET", f"{W}/entries/{{entry_id}}/executions"): get(f"{at}/entries/{scene.entry}/executions", owner),
        ("GET", f"{W}/snapshots/{{snapshot_id}}"): get(f"{at}/snapshots/{scene.snapshot}", owner),
        ("POST", f"{W}/reconstruction"): post(f"{at}/reconstruction", owner, snapshot=scene.snapshot, entries=[scene.seen]),
        ("GET", f"{W}/watched"): get(f"{at}/watched", owner),
        ("GET", f"{W}/stream"): get(f"{at}/stream", None, token=str(uuid4())),
        ("POST", f"{W}/documents/{{entry_id}}"): post(f"{at}/documents/{scene.entry}", owner),
        ("POST", f"{W}/chat"): post(f"{at}/chat", owner, message_id=str(uuid4()), text="another question"),
        ("GET", f"{W}/chat"): get(f"{at}/chat", owner),
        ("GET", f"{W}/chat/stream"): get(f"{at}/chat/stream", owner, token=scene.chat_token),
        ("POST", f"{W}/chat/tools"): Asked(
            f"{at}/chat/tools", None, {"params": {"token": scene.chat_token, "call": "x"}, "json": {"ok": True}}
        ),
        ("POST", f"{W}/chat/choices"): post(
            f"{at}/chat/choices", None, message_id=scene.message, call="x", choice="applied"
        ),
        ("POST", f"{W}/chat/{{message_id}}/stop"): post(f"{at}/chat/{scene.message}/stop", owner),
        ("GET", f"{W}/chat/{{message_id}}/sent"): get(f"{at}/chat/{scene.message}/sent", None, entry=str(scene.entry)),
        ("GET", f"{W}/chat/{{message_id}}/tools/{{call}}"): get(f"{at}/chat/{scene.message}/tools/x", None),
    }


async def ask(client: TestClient, method: str, asked: Asked, headers: Any) -> tuple[int, str]:
    """The status and what it said; an error nothing caught is a 500."""
    try:
        answer = await client.request(method, asked.url, headers=headers or {}, **asked.options)
        return answer.status_code, answer.text
    except Exception as error:
        return 500, repr(error)


async def test_every_route_refuses_whoever_has_no_business_there(test_client: TestClient, scene: Scene):
    guarded = every_guarded_route(scene)
    there = {(method, path) for method, path, _ in every_route()}
    named = NEEDS_NO_SIGN_IN | ABOUT_THE_CALLER | set(guarded)
    assert (there - named, named - there) == (set(), set()), "routes not named here, and names of no route"

    let_in: list[tuple[Any, ...]] = []
    for route, asked in guarded.items():
        code, said = await ask(test_client, route[0], asked, None)
        # A stream's token stands for whoever was given it (EventSource sends no headers).
        if code != 401 and not (route == ("GET", f"{W}/stream") and 400 <= code < 500):
            let_in.append((route, "nobody", code, said[:200]))
        for who, headers in scene.outsiders.items():
            code, said = await ask(test_client, route[0], asked, headers)
            theirs_too = (route in ANY_STAFF and who == "an instructor elsewhere") or (
                # A classmate asking for the activity is given their own work in it.
                route == ("GET", "/workspace/default") and who == "a classmate"
            )
            if not theirs_too and not 400 <= code < 500:
                let_in.append((route, who, code, said[:200]))
    assert let_in == []

    # The same requests, by somebody each is for. Sharing goes first, which a
    # call needs, and what deletes goes last. 404 is what an admin is told of
    # an id that is nobody's, which is to be let in.
    turned_away = []
    for route, asked in sorted(
        guarded.items(), key=lambda one: (one[0] != ("POST", "/workspace/share"), one[0][0] == "DELETE")
    ):
        if asked.insider is not None:
            code, said = await ask(test_client, route[0], asked, asked.insider)
            if code >= 400 and not (code == 404 and route[1].startswith(("/admin/lti", "/admin/agent"))):
                turned_away.append((route, code, said[:200]))
    assert turned_away == []


def holds_nothing(said: str) -> bool:
    """An answer with nothing in it, as an entry that isn't there is given."""
    try:
        body = json.loads(said)
    except ValueError:
        return False
    listed = [value for key, value in body.items() if key in ("versions", "executions", "entries")]
    return bool(listed) and all(one in ([], {}) or all(e.get("content") is None for e in one) for one in listed)


async def test_ones_own_workspace_is_no_way_to_somebody_elses_things(test_client: TestClient, scene: Scene):
    """Every route that takes a second id, asked under a workspace the caller
    may do anything in."""
    entry, version = scene.entry, scene.seen["content_version"]
    write = {
        "op": "write",
        "transaction": str(uuid4()),
        "id": str(entry),
        "content_version": version,
        "content": {"type": "text", "content": "overwritten"},
    }
    save = {
        "op": "save",
        "transaction": str(uuid4()),
        "id": str(entry),
        "document": version,
        "content_version": version,
        "content": "overwritten",
        "update": "AAA=",
    }
    given = []
    for who, headers in scene.outsiders.items():
        at = f"/wsfs/workspaces/{scene.own_work[who].id}"
        for method, url, options in (
            ("GET", f"entries/{entry}/content", {}),
            ("GET", f"entries/{entry}/content", {"params": {"content": version}}),
            ("GET", f"entries/{entry}/history", {}),
            ("GET", f"entries/{entry}/executions", {}),
            ("GET", f"snapshots/{scene.snapshot}", {}),
            ("GET", f"blobs/{scene.digest}", {}),
            ("POST", "reconstruction", {"json": {"snapshot": scene.snapshot, "entries": [scene.seen]}}),
            ("POST", f"documents/{entry}", {"json": {}}),
            ("POST", "transactions", {"json": write}),
            ("POST", "transactions", {"json": save}),
            ("POST", "chat", {"json": {"message_id": scene.message, "text": "the same question"}}),
            ("GET", f"chat/{scene.message}/sent", {"params": {"entry": str(entry)}}),
            ("GET", f"chat/{scene.message}/tools/x", {}),
            ("POST", "chat/choices", {"json": {"message_id": scene.message, "call": "x", "choice": "applied"}}),
        ):
            code, said = await ask(test_client, method, Asked(f"{at}/{url}", None, options), headers)
            if not 400 <= code < 500 and not (code == 200 and holds_nothing(said)):
                given.append((who, method, url, code, said[:200]))
    assert given == []


async def test_an_answers_token_opens_its_stream_from_anywhere(test_client: TestClient, scene: Scene):
    """Accepted: see the top."""
    who = "a student elsewhere"
    at, headers = f"/wsfs/workspaces/{scene.own_work[who].id}", scene.outsiders[who]
    answer = await test_client.get(f"{at}/chat/stream", headers=headers, params={"token": scene.chat_token})
    assert answer.status_code == 200


async def test_the_hash_of_somebodys_file_is_no_way_to_its_bytes(test_client: TestClient, scene: Scene):
    """Whatever somebody who knows the hash, and hasn't the bytes, sends to a
    workspace of their own: bytes that aren't those, or a change that says a
    file holds them, one that lands or one that is refused and kept. With the
    bytes themselves they may, and then it is their file."""
    who = "a student elsewhere"
    headers, at = scene.outsiders[who], f"/wsfs/workspaces/{scene.own_work[who].id}"
    named = {"type": "binary", "hash": scene.digest, "size": len(scene.data), "mime": "image/png"}

    async def submit(change: dict[str, Any]) -> int:
        return (await test_client.post(f"{at}/transactions", headers=headers, json=change)).status_code

    async def read() -> int:
        return (await test_client.get(f"{at}/blobs/{scene.digest}", headers=headers)).status_code

    entry = uuid4()
    mine = created(entry, "mine.png")
    assert await submit(mine) == 200
    write = {"op": "write", "id": str(entry), "content_version": mine["transaction"], "content": named}
    answers = {
        f"{method} {path}": (await test_client.request(method, f"{at}/{path}", headers=headers, content=b"not it")).status_code
        for method, path in (
            ("PUT", f"blobs/{scene.digest}"),
            ("PUT", f"assets/{scene.digest}"),
            ("PUT", f"assets/{scene.digest}?purpose=document-view"),
        )
    }
    for how, change in {
        "a new file": created(uuid4(), "copy.png") | {"content": named},
        "a new file somewhere that isn't": created(uuid4(), "copy.png") | {"content": named, "parent": str(uuid4())},
        "a save": write | {"transaction": str(uuid4())},
        "a save over a version that isn't": write | {"transaction": str(uuid4()), "content_version": str(uuid4())},
        "a draft": write | {"transaction": str(uuid4()), "draft": True},
    }.items():
        answers[how] = await submit(change)
        assert await read() == 404, how
    assert set(answers.values()) == {409}, answers
    offline = created(uuid4(), "offline.png") | {"content": named}
    queued = await test_client.post(f"{at}/initialize", headers=headers, json={"outbox": [offline]})
    assert queued.json()["applied_transactions"] == []
    assert await read() == 404

    sent = await test_client.put(f"{at}/blobs/{scene.digest}", headers=headers, content=scene.data)
    assert sent.status_code == 200
    assert await submit(created(uuid4(), "copy.png") | {"content": named}) == 200
    assert await read() == 200


async def test_a_file_uploaded_before_uploads_were_recorded_can_still_be_made(test_client: TestClient, scene: Scene):
    """Its bytes were stored by the version before, and the change that names
    them arrives after the update. Nobody else has them, so they are theirs."""
    who = "a student elsewhere"
    data = b"sent before the update " + os.urandom(8)
    digest = hashlib.sha256(data).hexdigest()
    assert await get_backend().blobs.store(digest, data)
    named = {"type": "binary", "hash": digest, "size": len(data), "mime": "image/png"}
    answer = await test_client.post(
        f"/wsfs/workspaces/{scene.own_work[who].id}/transactions",
        headers=scene.outsiders[who],
        json=created(uuid4(), "mine.png") | {"content": named},
    )
    assert answer.status_code == 200, answer.text


@pytest.mark.parametrize("way", ["behind a create that is refused", "a write", "a draft"])
async def test_naming_somebody_elses_bytes_is_no_way_to_them(test_client: TestClient, scene: Scene, way: str):
    """A hash is no secret. Whoever names one in a workspace of their own, by a
    request that is refused and kept, has not thereby got the bytes: not by
    their hash, not by the id of what was kept, not by its row, not for the
    tutor, and not for a file made of them afterwards."""
    from llms.tutor import screen

    for who, headers in scene.outsiders.items():
        mine = scene.own_work[who].id
        at = f"/wsfs/workspaces/{mine}"
        entry, sent = uuid4(), str(uuid4())
        bytes_named = {"type": "binary", "hash": scene.digest, "size": len(scene.data), "mime": "image/png"}
        write = {"op": "write", "transaction": sent, "id": str(entry), "content_version": str(uuid4()), "content": bytes_named}
        if way == "behind a create that is refused":
            outbox = [created(entry, "no/such name.png"), write]
            answer = await test_client.post(f"{at}/initialize", headers=headers, json={"outbox": outbox})
        else:
            creation = created(entry, "mine.png")
            made = await test_client.post(f"{at}/transactions", headers=headers, json=creation)
            assert made.status_code == 200 and not made.json()["rejected"], made.text
            write |= {"content_version": creation["transaction"], "draft": way == "a draft"}
            answer = await test_client.post(f"{at}/transactions", headers=headers, json=write)
        assert answer.status_code in (200, 409), answer.text

        given = []
        listed = (await test_client.get(f"{at}/entries/{entry}/history", headers=headers)).json().get("versions", [])
        doors = [
            ("its hash", f"blobs/{scene.digest}", {}),
            ("its id", f"entries/{entry}/content", {"params": {"content": sent}}),
            *(("its row", f"entries/{entry}/content", {"params": {"kept": one["kept"]}}) for one in listed if one.get("kept")),
        ]
        for door, url, options in doors:
            read = await test_client.get(f"{at}/{url}", headers=headers, **options)
            if read.status_code == 200 or scene.data in read.content:
                given.append((who, door, read.status_code))
        if await screen.load_owned_picture(get_backend(), [mine], scene.digest) is not None:
            given.append((who, "the tutor", 200))
        again = created(uuid4(), "again.png") | {"content": bytes_named}
        made = await test_client.post(f"{at}/transactions", headers=headers, json=again)
        if not made.json().get("rejected"):
            given.append((who, "a file made of them", made.status_code))
        assert given == [], way
