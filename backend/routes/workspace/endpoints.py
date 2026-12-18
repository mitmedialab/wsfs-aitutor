"""A person's workspaces: opening one, making one, sharing one, and joining
somebody else's.

Ids travel base58-encoded (`utils.base58`). A user reaches a workspace
through a `WorkspaceSubscription`: its owner holds one from the start, and
joining a shared workspace makes another. Holding one is not the whole rule:
`routes/filesystems.access_to` also asks the course, on every request.

TWO WAYS IN for somebody else. A SHARED workspace opens, by its ordinary link,
to people in its course (`/workspace/subscribe`). A GUEST LINK opens it to
anybody holding the link, with or without an account, where the activity
allows it (`routes/workspace/guest_links.py`).
"""

from database.models.course import Course
from database.models.course_activity import CourseActivity, ActivitySlug, WorkspaceConfig
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from database.sqlmodel_utils.locks import one_at_a_time
from routes.dependencies import DBSessionDependency, UserIDDependency
from routes import filesystems, roles
from routes.workspace import starter_files
from routes.tutor_settings import answers, layout_for, require_model, thinking_for, tutor_settings
from utils.base58 import encode_uuid, decode_uuid
from wsfs import place as placing
from wsfs.backend import get_backend
from typing import Any, Literal
from uuid import UUID

import logging

from fastapi import APIRouter, HTTPException, status, Depends
from pydantic import BaseModel
from sqlmodel import col, select, and_
from sqlmodel.ext.asyncio.session import AsyncSession


router = APIRouter(prefix="/workspace")
logger = logging.getLogger(__name__)


async def tutor_shown(
    db_session: AsyncSession, viewer: UUID, workspace: Workspace, model: str | None
) -> dict[str, Any]:
    """The tutor's settings a workspace load tells the page
    (`routes/tutor_settings.py`): whether the tutor is there for `viewer` at
    all, which model answers -- the configured one, or `model` when the
    viewer may choose it -- its levels, what the tutor may change and
    whether it keeps notes, what the chat says, and the layout the page
    draws, for this viewer. Refuses (422, 403) a model the viewer may not
    have, as a question naming it would be.

    THE ONE PLACE THE PAGE LEARNS WHETHER IT HAS A TUTOR. Every route that
    opens a workspace answers with this, so somebody a guest link let in
    from outside the course is told before they ask, and their page draws
    neither the chat nor the tutor's place in the layout (`layout_for`).
    Course staff opening somebody else's work get the whole of it."""
    settings = await tutor_settings(db_session, workspace)
    chosen = await require_model(db_session, viewer, settings, model)
    answered = await answers(db_session, viewer, settings)
    # A `work` workspace names its activity, not its course.
    course_id = (
        await roles.course_of_activity(db_session, workspace.activity_id)
        if workspace.kind == "work"
        and workspace.activity_id is not None
        and workspace.user_id not in (None, viewer)
        else None
    )
    reviewing = course_id is not None and await roles.may_administer_course(
        db_session, viewer, course_id
    )
    return {
        "tutor": answered,
        "model": chosen,
        "thinking": list(thinking_for(settings, chosen)),
        "tutor_changes": settings.changes,
        "tutor_notes": settings.notes,
        "chat_title": settings.chat_title,
        "chat_description": settings.chat_description,
        "chat_placeholder": settings.chat_placeholder,
        "layout": layout_for(settings, answered, reviewing),
        "layout_file": settings.layout_file,
    }


def _work_only(workspace: Workspace) -> None:
    """Refuse (400) to share, join or make read-only anything but a
    person's work. Course, activity and tutor files are opened by course role
    (`routes/filesystems.py`), never by a share."""
    if workspace.kind != "work":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"A {workspace.kind} workspace is opened by course role, not shared or joined.",
        )


class GetWorkspace:
    class Request(BaseModel):
        workspace_id: str
        """The workspace's encoded id."""

    class Response(BaseModel):
        """A workspace, as one subscriber sees it."""

        shared: bool
        """Whether its owner has shared it, so others may join."""
        peer_to_peer: bool
        """Whether its activity lets students join one another's workspaces
        (`CourseActivity.peer_to_peer`)."""
        public: str
        """The workspace's encoded id, the same for everybody in it."""
        private: str
        """The caller's subscription to it, encoded: one per person in it."""
        name: str
        is_owner: bool
        """Whether the caller owns it."""
        config: WorkspaceConfig
        """Its activity's settings, or the defaults when none are set."""
        user_id: str
        """The owner's encoded id, except from `/workspace/subscribe`, which
        answers with the subscriber's."""
        readonly_filesystem: bool
        """Whether the owner has made the files read-only for everybody else
        (`Workspace.force_readonly_for_others`). The same value whoever asks,
        the owner included."""


@router.get("/", operation_id="workspace.get")
async def get_workspace(
    request: GetWorkspace.Request = Depends(),
    *,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> GetWorkspace.Response:
    """A workspace the caller is subscribed to, and may still be in
    (`routes/filesystems.access_to`).

    403 if they are not, or if it does not exist: the two are not told apart.
    """
    query = (
        select(Workspace, WorkspaceSubscription.id)
        .join(
            WorkspaceSubscription,
            and_(Workspace.id == WorkspaceSubscription.workspace_id),
        )
        .where(Workspace.id == decode_uuid(request.workspace_id))
        .where(WorkspaceSubscription.user_id == user_id)
        .where(Workspace.kind == "work")
    )

    result = await db_session.exec(query)
    tuple = result.one_or_none()

    if tuple is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this resource, or it does not exist.",
        )

    workspace, subscription_id = tuple
    assert workspace.activity_id is not None and workspace.user_id is not None
    if await filesystems.access_to(db_session, user_id, workspace) is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this resource, or it does not exist.",
        )

    peer_to_peer = await CourseActivity.Supports_Peer_to_Peer(
        db_session, workspace.activity_id
    )
    config = await CourseActivity.Get_Config(db_session, workspace.activity_id)

    public = encode_uuid(workspace.id)
    private = encode_uuid(subscription_id)
    is_owner = workspace.user_id == user_id

    readonly_filesystem = (
        workspace.force_readonly_for_others
        if workspace.force_readonly_for_others is not None
        else False
    )

    return GetWorkspace.Response(
        public=public,
        private=private,
        shared=workspace.shared,
        peer_to_peer=peer_to_peer,
        name=workspace.name,
        is_owner=is_owner,
        config=config if config is not None else WorkspaceConfig(),
        user_id=encode_uuid(workspace.user_id),
        readonly_filesystem=readonly_filesystem,
    )


class CreateWorkspace:
    class Request(BaseModel):
        activity_id: str
        """The activity's encoded id."""
        name: str

    class Response(GetWorkspace.Response):
        pass


@router.post("/create", operation_id="workspace.create")
async def create_workspace(
    request: CreateWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> CreateWorkspace.Response:
    """A new workspace for the caller in an activity, and their subscription to it.

    403 unless they may open the activity (`roles.require_may_open`: enrolled,
    not blocked, and for a student, once its date has passed). Nothing stops
    a second workspace in the same activity; `/workspace/default` opens the
    one `filesystems.work_of` finds, the same one every time.
    """
    activity_id = decode_uuid(request.activity_id)
    await roles.require_may_open(db_session, user_id, activity_id)

    workspace = await Workspace.Try_Create(
        db_session,
        Workspace(
            user_id=user_id,
            activity_id=activity_id,
            name=request.name,
        ),
    )

    if workspace is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to create workspace.",
        )

    # extract values to avoid needing to refresh the workspace model
    is_shared = workspace.shared
    name = workspace.name
    workspace_id = workspace.id
    is_owner = True

    subscription = await WorkspaceSubscription.Try_Create(
        db_session,
        WorkspaceSubscription(
            user_id=user_id,
            workspace_id=workspace.id,
        ),
    )

    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to create workspace subscription.",
        )

    peer_to_peer = await CourseActivity.Supports_Peer_to_Peer(db_session, activity_id)
    config = await CourseActivity.Get_Config(db_session, activity_id)

    return CreateWorkspace.Response(
        shared=is_shared,
        peer_to_peer=peer_to_peer,
        public=encode_uuid(workspace_id),
        private=encode_uuid(subscription.id),
        name=name,
        is_owner=is_owner,
        config=config if config is not None else WorkspaceConfig(),
        user_id=encode_uuid(user_id),
        readonly_filesystem=False,
    )


class SubscribeToWorkspace:
    class Request(BaseModel):
        workspace_id: str
        """The shared workspace's encoded id."""

    class Response(GetWorkspace.Response):
        pass


@router.post("/subscribe", operation_id="workspace.subscribe")
async def subscribe_to_workspace(
    request: SubscribeToWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> SubscribeToWorkspace.Response:
    """Join somebody else's shared workspace. Joining twice is harmless.

    COURSE SHARING: the joiner must be in the workspace's course. Refused
    with 400 when the workspace is the caller's own or is not shared; with
    403 unless the caller may open its activity (`roles.require_may_open`:
    enrolled in any role, not blocked, and for a student, once it has
    opened) or is a platform admin; and with 400 when a student would join
    another student's workspace in an activity that is not peer-to-peer.
    "Student" is relative to the workspace's course (`roles.is_student_in`):
    staff there, and platform admins, may join any shared workspace in it.
    404 if there is no such workspace. See `test_who_may_join_a_shared_workspace`.

    Somebody who came in by the workspace's GUEST LINK is already in it, and
    is answered as long as the link still lets them in, whether or not they
    are in the course (`routes/workspace/guest_links.py`).
    """
    workspace_id = decode_uuid(request.workspace_id)

    result = (
        await db_session.exec(select(Workspace).where(Workspace.id == workspace_id))
    ).one_or_none()

    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Workspace or owner not found.",
        )

    _work_only(result)
    assert result.activity_id is not None and result.user_id is not None

    if result.user_id == user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to your own workspace. This should've happened on workspace creation.",
        )

    supports_peer_to_peer = await CourseActivity.Supports_Peer_to_Peer(
        db_session, result.activity_id
    )
    config = await CourseActivity.Get_Config(db_session, result.activity_id)

    subscription = (
        await db_session.exec(
            select(WorkspaceSubscription)
            .where(WorkspaceSubscription.workspace_id == workspace_id)
            .where(WorkspaceSubscription.user_id == user_id)
        )
    ).first()

    if subscription is None or not subscription.by_guest_link:
        await _require_may_join(db_session, user_id, result)
    elif await filesystems.access_to(db_session, user_id, result) is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="The guest link you came in by no longer lets anybody in.",
        )

    if subscription is None:
        subscription = await WorkspaceSubscription.Get_Or_Create(
            db_session,
            WorkspaceSubscription(user_id=user_id, workspace_id=workspace_id),
            lambda cls: cls.user_id == user_id,
            lambda cls: cls.workspace_id == workspace_id,
        )

    if subscription is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Failed to create workspace subscription.",
        )

    subscription_id = subscription.id
    writable = not result.force_readonly_for_others

    return SubscribeToWorkspace.Response(
        shared=True,
        peer_to_peer=supports_peer_to_peer,
        public=request.workspace_id,
        private=encode_uuid(subscription_id),
        name=result.name,
        is_owner=False,
        config=config if config is not None else WorkspaceConfig(),
        user_id=encode_uuid(user_id),
        readonly_filesystem=not writable,
    )


async def _require_may_join(db_session: AsyncSession, user_id: UUID, workspace: Workspace) -> None:
    """Refuse unless the caller may join this workspace by its ordinary
    link: it is shared (400), they may open its activity or are a platform
    admin (403), and the peer-to-peer rule lets them (400)."""
    assert workspace.activity_id is not None and workspace.user_id is not None
    if not await Workspace.Is_Shared(db_session, workspace.id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to a non-shared workspace.",
        )

    if not await roles.is_platform_admin(db_session, user_id):
        # Refuses with why: not enrolled, blocked, or not open yet.
        await roles.require_may_open(db_session, user_id, workspace.activity_id)

    # Students relative to THIS course: staffing another one changes nothing.
    if await filesystems.students_kept_apart(db_session, user_id, workspace):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to another student's non-peer-to-peer workspace as a student.",
        )


class ShareWorkspace:
    class Request(BaseModel):
        workspace_id: str
        """The workspace's encoded id."""


@router.post(
    "/share", operation_id="workspace.share", status_code=status.HTTP_204_NO_CONTENT
)
async def share_workspace(
    request: ShareWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
):
    """Share a workspace, so others may join it with `/workspace/subscribe`.
    Sharing is never undone. 403 unless the caller owns it, as for
    `/workspace/set-readonly`; 404 if there is no such workspace.
    """
    workspace_id = decode_uuid(request.workspace_id)
    workspace = (
        await Workspace.Get(db_session, lambda cls: cls.id == workspace_id)
    ).one_or_none()
    if workspace is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Workspace not found."
        )
    _work_only(workspace)
    if workspace.owner_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to share this workspace.",
        )
    if not await Workspace.Is_Shared(db_session, workspace_id):
        await workspace.share(db_session)


class DefaultWorkspaceForActivity:
    @classmethod
    async def ExtractActivityIDorThrow(
        cls,
        slug_or_activity_id: str,
        db_session: AsyncSession,
    ):
        """The activity a slug names, or else the one an encoded id names.

        A slug wins over an id that happens to spell the same. 404 when it is
        neither; an id is not checked to exist.
        """
        from_slug = await ActivitySlug.Try_Get_Single(
            db_session, lambda cls: cls.slug == slug_or_activity_id
        )

        try:
            return (
                from_slug.activity_id
                if from_slug != None
                else decode_uuid(slug_or_activity_id)
            )
        except ValueError:
            raise HTTPException(status_code=404, detail="Invalid activity ID.")

    class Response(BaseModel):
        class StarterFile(BaseModel):
            """One of the activity's starter files, without its text.

            The server has already placed the files themselves in the
            workspace (`routes/workspace/starter_files.py`); this is what the
            page shows above them.
            """

            path: str
            """Its path in the activity's files, and in the workspace."""
            metadata_text: str | None = None
            """The text of the markdown file its settings name as its
            `metadata`, as `/activity` held it when the workspace was opened:
            what the page shows above the file. Null when they name none, or
            the file isn't there or isn't text."""

            @classmethod
            async def FromQuery(
                cls,
                activity_id: UUID,
                db_session: AsyncSession,
            ):
                """The files the activity's settings name as starter files,
                as they are in its files now: folders opened out, and a path
                that names nothing there yet left out."""
                entries, held = await starter_files.held_in_activity(db_session, activity_id)
                described = starter_files.described(entries, held)
                schema = get_backend().schema
                texts: dict[UUID, str | None] = {}
                for _, node in described.values():
                    if node.id not in texts:
                        texts[node.id] = await placing.text_of(schema, db_session, node)
                return [
                    cls(
                        path=placing.joined(path),
                        metadata_text=texts[described[path][1].id] if path in described else None,
                    )
                    for path in sorted(starter_files.chosen(entries, held))
                ]

        workspace_id: str
        """The workspace's encoded id."""
        raw_workspace_id: UUID
        """The same id, as a UUID."""
        course_name: str
        activity_name: str
        workspace: GetWorkspace.Response
        new: bool
        """Whether this request made the workspace."""
        starter_files: list["DefaultWorkspaceForActivity.Response.StarterFile"]
        encoded_user_id: str
        """The workspace owner's encoded id."""

        model: str | None = None
        """Which model answers questions in this workspace: the course's or
        the activity's, or the one the request's `model` named, when the
        caller may choose one (`routes/tutor_settings.py`).

        Nullable in the schema, but `tutor_shown`, the one place that
        decides, always names a model.
        """

        thinking: list[str] | None = None
        """The thinking levels `model` may be asked for, least first.

        SENT RATHER THAN LOOKED UP BY THE CLIENT, which is the whole reason
        this field exists. Models offer different levels -- two of them have no
        `off` (see `Offer` in `llm.py`) -- so a panel drawing the
        control has to be told which are real, and this is already the call
        that tells a workspace everything else it needs to open.

        ALWAYS FOR THE MODEL NAMED ABOVE, so the pair is coherent: a client
        showing these levels while asking a different model would be offering
        settings that get refused.

        Empty -- or null, when this sitting names no model at all -- draws no
        control rather than a dead one.
        """

        tutor_changes: Literal["never", "offer", "offer_or_apply"] | None = None
        """What the tutor may do to the student's work here
        (`TutorConfig.changes`): with `offer_or_apply`, the page offers the
        student the switch that lets it change their work without asking;
        otherwise not, and every change is a card. Null from an older server:
        `offer_or_apply`."""

        tutor_notes: bool | None = None
        """Whether the tutor keeps notes here (`TutorConfig.notes`), and so
        whether the Files menu offers them. Null from an older server: on."""

        tutor: bool
        """Whether the tutor is there for the person who opened this: one of
        the course's own people, or a platform admin
        (`tutor_settings.answers`). False for somebody a guest link let in
        from outside the course: the page draws no chat, no switch and no
        model or thinking control, and `layout` is already the one without
        the tutor. The server refuses their questions all the same.

        Not whether the activity's tutor is switched on: one switched off
        (`tutor.answers` false in its settings) is still drawn, and says it
        is unavailable when asked."""

        chat_title: str
        """What the empty chat says, before the first question: the activity's
        `tutor.chat_title`, else the course's, else "Ask the tutor"."""

        chat_description: str
        """The line under `chat_title`, resolved the same way."""

        chat_placeholder: str
        """What the empty question box says, resolved the same way."""

        layout: Literal["full", "file", "file_and_chat", "chat"] = "full"
        """What the page shows (`WorkspaceConfig.layout`): the files and
        editors with the tutor beside them; one file with the tutor beside
        it (`layout_file`); or the tutor alone. Without the tutor (`tutor`
        false), `full` has none beside the files, `chat` is `full`, and
        `file_and_chat` is `file`, the one file alone
        (`tutor_settings.layout_for`)."""

        layout_file: str | None = None
        """For `file_and_chat` and `file`, the one file shown, as a path in
        the workspace: `main.py`. A starter file, so it is there unless the
        student deleted it before the layout was set."""


@router.get("/default", operation_id="activity.default.get")
async def get_activity_default(
    slug_or_activity_id: str,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
    model: str | None = None,
) -> DefaultWorkspaceForActivity.Response:
    """This user's workspace for an activity, making one if they have none.

    403 unless they may open the activity (`roles.require_may_open`), even
    when they already have a workspace there: a block or a later date holds
    for a workspace made before it.

    PLACES THE ACTIVITY'S STARTER FILES this workspace was never given, before
    answering, so the client finds them when it connects: every one for a new
    workspace, and one an admin added since the last open for an old one. A
    file once given is not given again, and a student's own file is never
    overwritten. See `routes/workspace/starter_files.py`. The answer names
    each starter file's path, not its text, with the text of the markdown
    file its settings show above it (`metadata_text`).

    `model` forces which model answers here, instead of the configured one,
    and the response carries THAT model's thinking levels back with it.

    A QUERY PARAMETER RATHER THAN SOMETHING THE CLIENT DECIDES ALONE, because
    the levels have to come back with the model: which levels a model offers is
    the server's knowledge, and a client that chose the model itself would then
    have to be told the levels separately or guess them -- and a mismatched pair
    offers settings that get refused when the question is asked. Naming it here
    gets a coherent pair in one answer.

    FOR LOOKING AT A MODEL, NOT FOR RUNNING ONE: nothing is written down. An
    unknown name is refused (422), and so is a model other than the
    activity's for somebody who may not choose one (403): see
    `routes/tutor_settings.py`.
    """
    return await _default_workspace(
        slug_or_activity_id, db_session, user_id, model, give_starter_files=True, viewer=user_id
    )


async def _default_workspace(
    slug_or_activity_id: str,
    db_session: AsyncSession,
    user_id: UUID,
    model: str | None,
    *,
    give_starter_files: bool,
    viewer: UUID,
) -> DefaultWorkspaceForActivity.Response:
    """`/workspace/default` for `user_id`, the workspace's owner, as `viewer`
    sees it: the tutor's model is the one `viewer` may have.

    `give_starter_files` is False when somebody else is opening the owner's
    workspace (`/workspace/default/owner`): only the owner's own open places
    starter files.
    """
    activity_id = await DefaultWorkspaceForActivity.ExtractActivityIDorThrow(
        slug_or_activity_id, db_session
    )
    await roles.require_may_open(db_session, user_id, activity_id)

    [course_name, activity_name] = (
        await db_session.exec(
            select(Course.name, CourseActivity.name)
            .join(CourseActivity, CourseActivity.MatchToCourse())
            .where(CourseActivity.id == activity_id)
        )
    ).one()
    starter_files = await DefaultWorkspaceForActivity.Response.StarterFile.FromQuery(
        activity_id, db_session
    )

    tutor = await tutor_shown(
        db_session,
        viewer,
        Workspace(kind="work", name="", activity_id=activity_id, user_id=user_id),
        model,
    )
    """Decided here rather than by the panel that draws the control, and
    before any workspace is made, so a model refused makes nothing.

    Which levels a model has is settled long before anybody opens a workspace,
    and the load that already carries the starter files' headers can carry it
    too -- which is what spares the client a second round trip to find out.
    See `tutor_shown`.
    """

    workspace_id, new = await _work_for(db_session, user_id, activity_id)
    if give_starter_files:
        await _give(db_session, workspace_id, activity_id, user_id)
    workspace_id_str = encode_uuid(workspace_id)
    workspace = await get_workspace(
        GetWorkspace.Request(workspace_id=workspace_id_str),
        db_session=db_session,
        user_id=user_id,
    )
    return DefaultWorkspaceForActivity.Response(
        workspace_id=workspace_id_str,
        workspace=workspace,
        course_name=course_name,
        activity_name=activity_name,
        raw_workspace_id=workspace_id,
        new=new,
        starter_files=starter_files,
        encoded_user_id=encode_uuid(user_id),
        **tutor,
    )


async def _work_for(
    db_session: AsyncSession, user_id: UUID, activity_id: UUID
) -> tuple[UUID, bool]:
    """The person's work in the activity (`filesystems.work_of`), made with
    their subscription to it if they have none; and whether this made it.

    ONE AT A TIME PER PERSON AND ACTIVITY. A first open in two tabs at once
    would otherwise have both find none and both make one, and the person
    would have two workspaces, opened by turns. So a request that finds none
    takes a lock (`one_at_a_time`) and looks again; the workspace and its
    owner's subscription are made in the one commit that ends the lock, so
    the second request, let through, finds both. An open that finds its
    workspace, which is every open but the first, takes no lock.
    """
    existing = await filesystems.work_of(db_session, user_id, activity_id)
    if existing is not None:
        return existing, False
    await one_at_a_time(db_session, "work", user_id, activity_id)
    existing = await filesystems.work_of(db_session, user_id, activity_id)
    if existing is not None:
        await db_session.commit()
        return existing, False
    workspace = Workspace(user_id=user_id, activity_id=activity_id, name="default")
    workspace_id = workspace.id
    db_session.add(workspace)
    await db_session.flush()
    db_session.add(WorkspaceSubscription(user_id=user_id, workspace_id=workspace_id))
    await db_session.commit()
    return workspace_id, True


async def _give(
    db_session: AsyncSession, workspace_id: UUID, activity_id: UUID, owner_id: UUID
) -> None:
    """`starter_files.give`, which never stops the workspace opening.

    A placement that fails is logged and recorded as nothing, so the next
    open tries again. Opening without a starter file costs the student that
    file until then; refusing to open would cost them the whole workspace.
    """
    try:
        await starter_files.give(
            db_session,
            workspace_id=workspace_id,
            activity_id=activity_id,
            owner_id=owner_id,
        )
    except Exception:
        logger.exception("could not give workspace %s its starter files", workspace_id)
        await db_session.rollback()


class DefaultWorkspaceForActivityOfUser:
    class Response(DefaultWorkspaceForActivity.Response):
        """`/workspace/default`'s answer, for somebody else's workspace."""

        email: str | None = None
        """The owner's email; null when the caller is the owner, or came in
        by a guest link."""

        readonly: bool = False
        """Whether the owner has made the files read-only for others. Always
        false when the caller is the owner."""

        @classmethod
        def FromDefaultWorkspace(
            cls,
            email: str | None,
            readonly: bool,
            response: DefaultWorkspaceForActivity.Response,
        ):
            """`response`, every field of it, with the two only this
            answer has. Every field: the tutor's (`tutor_shown`) decide what
            the page draws, for whoever opened it."""
            return DefaultWorkspaceForActivityOfUser.Response(
                **{**dict(response), "email": email, "readonly": readonly}
            )


@router.get("/default/owner", operation_id="activity.default.get.owner")
async def get_activity_default_for_owner(
    owner: str,
    slug_or_activity_id: str,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
    model: str | None = None,
) -> DefaultWorkspaceForActivityOfUser.Response:
    """`owner`'s workspace in an activity, joined if the caller is not in it yet.

    `owner` is an encoded user id; when it is the caller's own, this is
    `/workspace/default`. Otherwise the caller joins the owner's workspace by
    the rules of `/workspace/subscribe`, which may refuse (400). 404 if the
    owner has no workspace in the activity. Somebody else opening it places
    no starter files: only the owner's own open does.

    `model` forces which model answers, exactly as it does on the route above
    -- and it is handed on to both of the calls below, so that looking at
    somebody else's workspace with a model named shows that model.

    WHO IS CHECKED. The caller, by `/workspace/subscribe`: in the course
    (`roles.require_may_open`) or a platform admin, or let in by the
    workspace's guest link. The owner, by `/workspace/default`'s own
    `require_may_open`: a workspace whose owner may not open it opens for
    nobody.

    SOMEBODY LET IN BY A GUEST LINK is not told the owner's email: it comes
    back empty. The tutor's fields are the caller's, not the owner's
    (`tutor_shown`): from outside the course, no tutor (`tutor` false) and
    the layout without it. One of the course's own people who came by the
    link has the tutor, told the activity's instructions by the server
    (`llms/tutor/briefing.py`).
    """
    owner_id = decode_uuid(owner)
    if owner_id == user_id:
        return DefaultWorkspaceForActivityOfUser.Response.FromDefaultWorkspace(
            None,
            False,
            await get_activity_default(
                slug_or_activity_id,
                db_session,
                user_id,
                model,
            ),
        )

    activity_id = await DefaultWorkspaceForActivity.ExtractActivityIDorThrow(
        slug_or_activity_id, db_session
    )

    workspace_id = await filesystems.work_of(db_session, owner_id, activity_id)
    if workspace_id is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User doesn't have a workspace.",
        )
    owner_email: str | None = (
        await db_session.exec(select(User.email).where(User.id == owner_id))
    ).one()

    response = await subscribe_to_workspace(
        SubscribeToWorkspace.Request(workspace_id=encode_uuid(workspace_id)),
        db_session,
        user_id,
    )

    by_guest_link = (
        await db_session.exec(
            select(WorkspaceSubscription.by_guest_link)
            .where(WorkspaceSubscription.workspace_id == workspace_id)
            .where(WorkspaceSubscription.user_id == user_id)
        )
    ).one()

    default = await _default_workspace(
        slug_or_activity_id, db_session, owner_id, model, give_starter_files=False, viewer=user_id
    )
    if by_guest_link:
        owner_email = None

    return DefaultWorkspaceForActivityOfUser.Response.FromDefaultWorkspace(
        owner_email, response.readonly_filesystem, default
    )


class SetWorkspaceReadonly:
    class Request(BaseModel):
        workspace_id: str
        """The workspace's encoded id."""
        readonly: bool
        """True: others in the workspace may read its files but not change
        them. The owner may always change them."""


@router.post("/set-readonly", operation_id="workspace.set_readonly")
async def set_workspace_readonly(
    request: SetWorkspaceReadonly.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
):
    """Make a workspace's files read-only, or writable again, for everybody
    but its owner. 403 unless the caller owns it; 404 if there is none."""
    workspace_id = decode_uuid(request.workspace_id)
    workspace = (
        await Workspace.Get(db_session, lambda cls: cls.id == workspace_id)
    ).one_or_none()
    if workspace is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Workspace not found."
        )
    _work_only(workspace)
    if workspace.owner_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to modify this workspace.",
        )
    workspace.force_readonly_for_others = request.readonly
    await db_session.commit()


class Subscribed:
    class Workspace(BaseModel):
        """One workspace the caller is in."""

        owner_email: str
        is_owner: bool
        """Whether the caller owns it."""
        owner_encoded_id: str
        activity_slug: str
        """Its activity's slug: with `owner_encoded_id`, what
        `/workspace/default/owner` opens it by."""

    class Response(BaseModel):
        byCourse: dict[str, list["Subscribed.Workspace"]]
        """Keyed by course name; each list by owner's email."""


@router.get("/subscribed", operation_id="workspace.subscribed")
async def get_subscribed_workspaces(
    user_id: UserIDDependency,
    db_session: DBSessionDependency,
) -> Subscribed.Response:
    """Every workspace this user may move to from here: their own and those
    they have joined, while they may still be in them
    (`routes/filesystems.access_to`). A workspace whose activity has no slug
    is left out."""
    rows = (
        await db_session.exec(
            select(
                Course.name,
                ActivitySlug.slug,
                User,
                Workspace,
            )
            .join(CourseActivity, CourseActivity.MatchToCourse())
            .join(ActivitySlug, ActivitySlug.MatchToActivity())
            .join(Workspace, Workspace.MatchToActivity())
            # NOTE: joined to the workspace's OWNER, not the subscriber (who is
            # always `user_id` and so would be the same on every row).
            .join(User, Workspace.MatchToUser())
            .join(WorkspaceSubscription, WorkspaceSubscription.MatchToWorkspace())
            .where(WorkspaceSubscription.user_id == user_id)
            .order_by(col(Course.name), col(User.email))
        )
    ).all()

    byCourse: dict[str, list[Subscribed.Workspace]] = {}
    for course_name, slug, owner, workspace in rows:
        if await filesystems.access_to(db_session, user_id, workspace) is None:
            continue
        byCourse.setdefault(course_name, []).append(
            Subscribed.Workspace(
                owner_email=owner.email,
                is_owner=owner.id == user_id,
                owner_encoded_id=encode_uuid(owner.id),
                activity_slug=slug,
            )
        )

    return Subscribed.Response(byCourse=byCourse)
