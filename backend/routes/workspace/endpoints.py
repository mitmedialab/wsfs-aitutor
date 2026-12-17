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
from database.models.course_event import CourseEvent, CourseEventSlug, WorkspaceConfig
from database.models.file_system import (
    StarterFile,
    StarterFileMetaData,
)
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from routes.dependencies import DBSessionDependency, UserIDDependency
from routes import filesystems, roles
from routes.workspace import starter_files
from llms.tutor.deployed import TUTOR
from utils.base58 import encode_uuid, decode_uuid
from uuid import UUID

import logging

from fastapi import APIRouter, HTTPException, status, Depends
from pydantic import BaseModel
from sqlmodel import col, select, and_
from sqlmodel.ext.asyncio.session import AsyncSession

from asyncio import gather

router = APIRouter(prefix="/workspace")
logger = logging.getLogger(__name__)


class TutorSettings(BaseModel):
    """Which model answers in a workspace, and what it may be asked for."""

    model: str
    """The model's own id, as its provider spells it -- what a question sends
    and what the transcript records. See `llms/tutor/llm.py`."""

    thinking: list[str]
    """The levels that model may be asked for, least first.

    THE MODEL'S OWN, OR A SUBSET OF THEM. A sitting is free to offer fewer
    than the model has -- three of the four can be told not to think at all,
    and a course that would rather nobody did can simply not offer `off` --
    but never MORE, since a level the model does not have is refused when the
    question is asked rather than when it is offered.

    Empty means no choice to make, which draws no control at all.
    """


def _running(model: str) -> TutorSettings:
    """A model, with every level it offers. See `tutoring.py`."""
    return TutorSettings(model=model, thinking=list(TUTOR.thinking(model)))


def tutor_settings_for(model: str | None = None) -> TutorSettings:
    """Which tutor settings this sitting runs with: the configured model and
    its levels, unless `model` names another.

    `model` is a caller saying "this model, now" -- which is what somebody
    testing a model means. It is not written down anywhere: a model looked at
    for a minute is not what that student is running.
    """
    if model is not None:
        if model not in TUTOR.offered:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=(
                    f"no such model: {model}."
                    f" Offered: {', '.join(TUTOR.offered)}"
                ),
            )
        """REFUSED RATHER THAN IGNORED. Somebody who mistypes a model name is
        testing a model, and silently handing them the configured one would have
        them read an answer from something other than what they think they are
        looking at -- which is the one failure this whole parameter exists to
        avoid."""
        return _running(model)

    return _running(TUTOR.model)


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
        (`CourseEvent.peer_to_peer`)."""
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
    assert workspace.course_event_id is not None and workspace.user_id is not None
    if await filesystems.access_to(db_session, user_id, workspace) is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this resource, or it does not exist.",
        )

    peer_to_peer = await CourseEvent.Supports_Peer_to_Peer(
        db_session, workspace.course_event_id
    )
    config = await CourseEvent.Get_Config(db_session, workspace.course_event_id)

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
        course_event_id: str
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
    first it finds.
    """
    course_event_id = decode_uuid(request.course_event_id)
    await roles.require_may_open(db_session, user_id, course_event_id)

    workspace = await Workspace.Try_Create(
        db_session,
        Workspace(
            user_id=user_id,
            course_event_id=course_event_id,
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

    peer_to_peer = await CourseEvent.Supports_Peer_to_Peer(db_session, course_event_id)
    config = await CourseEvent.Get_Config(db_session, course_event_id)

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
    assert result.course_event_id is not None and result.user_id is not None

    if result.user_id == user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to your own workspace. This should've happened on workspace creation.",
        )

    supports_peer_to_peer = await CourseEvent.Supports_Peer_to_Peer(
        db_session, result.course_event_id
    )
    config = await CourseEvent.Get_Config(db_session, result.course_event_id)

    subscription = (
        await db_session.exec(
            select(WorkspaceSubscription)
            .where(WorkspaceSubscription.workspace_id == workspace_id)
            .where(WorkspaceSubscription.user_id == user_id)
        )
    ).first()

    if subscription is None or not subscription.by_guest_link:
        await _require_may_join(db_session, user_id, result, supports_peer_to_peer)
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


async def _require_may_join(
    db_session: AsyncSession, user_id: UUID, workspace: Workspace, peer_to_peer: bool
) -> None:
    """Refuse unless the caller may join this workspace by its ordinary
    link: it is shared (400), they may open its activity or are a platform
    admin (403), and the peer-to-peer rule lets them (400)."""
    assert workspace.course_event_id is not None and workspace.user_id is not None
    if not await Workspace.Is_Shared(db_session, workspace.id):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to a non-shared workspace.",
        )

    if not await roles.is_platform_admin(db_session, user_id):
        # Refuses with why: not enrolled, blocked, or not open yet.
        await roles.require_may_open(db_session, user_id, workspace.course_event_id)

    # Students relative to THIS course: staffing another one changes nothing.
    course_id = await roles.course_of_event(db_session, workspace.course_event_id)
    subscriber_is_student = course_id is None or await roles.is_student_in(
        db_session, user_id, course_id
    )
    owner_is_student = course_id is None or await roles.is_student_in(
        db_session, workspace.user_id, course_id
    )
    if subscriber_is_student and not peer_to_peer and owner_is_student:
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


class DefaultWorkspaceForCourseEvent:
    @classmethod
    async def ExtractCourseEventIDorThrow(
        cls,
        slug_or_course_event_id: str,
        db_session: AsyncSession,
    ):
        """The course event a slug names, or else the one an encoded id names.

        A slug wins over an id that happens to spell the same. 404 when it is
        neither; an id is not checked to exist.
        """
        from_slug = await CourseEventSlug.Try_Get_Single(
            db_session, lambda cls: cls.slug == slug_or_course_event_id
        )

        try:
            return (
                from_slug.course_event_id
                if from_slug != None
                else decode_uuid(slug_or_course_event_id)
            )
        except ValueError:
            raise HTTPException(status_code=404, detail="Invalid course event ID.")

    class Response(BaseModel):
        class StarterFile(BaseModel):
            """One of the activity's starter files, without its text.

            The server has already placed the files themselves in the
            workspace (`routes/workspace/starter_files.py`); this is what the
            client shows beside them.
            """

            path: str
            metadata: str | None
            """Whatever the instructor attached to the file, as text; null for
            nothing. The client shows it above files of the same name."""

            @classmethod
            async def FromQuery(
                cls,
                course_event_id: UUID,
                db_session: AsyncSession,
            ):
                """The activity's starter files' paths, each with its metadata."""
                starter_files = (
                    await db_session.exec(
                        select(StarterFile.path, StarterFileMetaData.content)
                        .join(
                            StarterFileMetaData,
                            StarterFileMetaData.MatchToStarterFile(),
                            isouter=True,
                        )
                        .where(col(StarterFile.course_event_id) == course_event_id)
                    )
                ).all()

                return [
                    cls(path=path, metadata=metadata)
                    for path, metadata in starter_files
                ]

        workspace_id: str
        """The workspace's encoded id."""
        raw_workspace_id: UUID
        """The same id, as a UUID."""
        course_name: str
        course_event_name: str
        workspace: GetWorkspace.Response
        new: bool
        """Whether this request made the workspace."""
        starter_files: list["DefaultWorkspaceForCourseEvent.Response.StarterFile"]
        course_event_description: str
        """The activity's description, which the tutor is given as its
        instructions."""
        encoded_user_id: str
        """The workspace owner's encoded id."""

        model: str | None = None
        """Which model answers questions in this workspace: the configured
        one, or the one the request's `model` forced.

        Nullable in the schema, but `tutor_settings_for`, the one place that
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


@router.get("/default", operation_id="course_event.default.get")
async def get_course_event_default(
    slug_or_course_event_id: str,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
    model: str | None = None,
) -> DefaultWorkspaceForCourseEvent.Response:
    """This user's workspace for a course event, making one if they have none.

    403 unless they may open the activity (`roles.require_may_open`), even
    when they already have a workspace there: a block or a later date holds
    for a workspace made before it.

    PLACES THE ACTIVITY'S STARTER FILES this workspace was never given, before
    answering, so the client finds them when it connects: every one for a new
    workspace, and one an admin added since the last open for an old one. A
    file once given is not given again, and a student's own file is never
    overwritten. See `routes/workspace/starter_files.py`. The answer names
    each starter file's path and metadata, not its text.

    `model` forces which model answers here, instead of the configured one,
    and the response carries THAT model's thinking levels back with it.

    A QUERY PARAMETER RATHER THAN SOMETHING THE CLIENT DECIDES ALONE, because
    the levels have to come back with the model: which levels a model offers is
    the server's knowledge, and a client that chose the model itself would then
    have to be told the levels separately or guess them -- and a mismatched pair
    offers settings that get refused when the question is asked. Naming it here
    gets a coherent pair in one answer.

    FOR LOOKING AT A MODEL, NOT FOR RUNNING ONE: nothing is written down. An
    unknown name is refused rather than ignored. See `tutor_settings_for`.
    """
    return await _default_workspace(
        slug_or_course_event_id, db_session, user_id, model, give_starter_files=True
    )


async def _default_workspace(
    slug_or_course_event_id: str,
    db_session: AsyncSession,
    user_id: UUID,
    model: str | None,
    *,
    give_starter_files: bool,
) -> DefaultWorkspaceForCourseEvent.Response:
    """`/workspace/default` for `user_id`, the workspace's owner.

    `give_starter_files` is False when somebody else is opening the owner's
    workspace (`/workspace/default/owner`): only the owner's own open places
    starter files.
    """
    course_event_id = await DefaultWorkspaceForCourseEvent.ExtractCourseEventIDorThrow(
        slug_or_course_event_id, db_session
    )
    await roles.require_may_open(db_session, user_id, course_event_id)

    workspace_result, course_result = await gather(
        db_session.exec(
            select(Workspace.id)
            .join(User, onclause=Workspace.MatchToUser())
            .where(Workspace.kind == "work")
            .where(Workspace.course_event_id == course_event_id)
            .where(User.id == user_id)
        ),
        db_session.exec(
            select(Course.name, CourseEvent.name, CourseEvent.description)
            .join(CourseEvent, CourseEvent.MatchToCourse())
            .where(CourseEvent.id == course_event_id)
        ),
    )

    workspace_id = workspace_result.first()
    [course_name, course_event_name, course_event_description] = course_result.one()
    starter_files = await DefaultWorkspaceForCourseEvent.Response.StarterFile.FromQuery(
        course_event_id, db_session
    )

    tutor = tutor_settings_for(model=model)
    """Decided here rather than by the panel that draws the control.

    Which levels a model has is settled long before anybody opens a workspace,
    and the load that already carries the starter files' headers and the course
    description can carry it too -- which is what spares the client a second
    round trip to find out. See `tutor_settings_for`.
    """

    if workspace_id is None:
        new_workspace = await create_workspace(
            CreateWorkspace.Request(
                course_event_id=encode_uuid(course_event_id), name="default"
            ),
            db_session,
            user_id,
        )
        if give_starter_files:
            await _give(db_session, decode_uuid(new_workspace.public), course_event_id, user_id)

        return DefaultWorkspaceForCourseEvent.Response(
            workspace_id=new_workspace.public,
            workspace=new_workspace,
            course_name=course_name,
            course_event_name=course_event_name,
            raw_workspace_id=decode_uuid(new_workspace.public),
            new=True,
            starter_files=starter_files,
            course_event_description=course_event_description,
            encoded_user_id=encode_uuid(user_id),
            model=None if tutor is None else tutor.model,
            thinking=None if tutor is None else tutor.thinking,
        )
    else:
        if give_starter_files:
            await _give(db_session, workspace_id, course_event_id, user_id)
        workspace_id_str = encode_uuid(workspace_id)
        workspace = await get_workspace(
            GetWorkspace.Request(workspace_id=workspace_id_str),
            db_session=db_session,
            user_id=user_id,
        )
        return DefaultWorkspaceForCourseEvent.Response(
            workspace_id=workspace_id_str,
            workspace=workspace,
            course_name=course_name,
            course_event_name=course_event_name,
            raw_workspace_id=workspace_id,
            new=False,
            starter_files=starter_files,
            course_event_description=course_event_description,
            encoded_user_id=encode_uuid(user_id),
            model=None if tutor is None else tutor.model,
            thinking=None if tutor is None else tutor.thinking,
        )


async def _give(
    db_session: AsyncSession, workspace_id: UUID, course_event_id: UUID, owner_id: UUID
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
            course_event_id=course_event_id,
            owner_id=owner_id,
        )
    except Exception:
        logger.exception("could not give workspace %s its starter files", workspace_id)
        await db_session.rollback()


class DefaultWorkspaceForCourseEventOfUser:
    class Response(DefaultWorkspaceForCourseEvent.Response):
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
            response: DefaultWorkspaceForCourseEvent.Response,
        ):
            return DefaultWorkspaceForCourseEventOfUser.Response(
                ## begin -- specific to subscribed workspace
                email=email,
                readonly=readonly,
                ## end
                course_event_name=response.course_event_name,
                course_event_description=response.course_event_description,
                model=response.model,
                thinking=response.thinking,
                course_name=response.course_name,
                new=response.new,
                raw_workspace_id=response.raw_workspace_id,
                starter_files=response.starter_files,
                workspace_id=response.workspace_id,
                workspace=response.workspace,
                encoded_user_id=response.encoded_user_id,
            )


@router.get("/default/owner", operation_id="course_event.default.get.owner")
async def get_course_event_default_for_owner(
    owner: str,
    slug_or_course_event_id: str,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
    model: str | None = None,
) -> DefaultWorkspaceForCourseEventOfUser.Response:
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

    SOMEBODY LET IN BY A GUEST LINK is not told the owner's email, nor the
    activity's description (the tutor's instructions, which may say more
    than a visitor should read): both come back empty.
    """
    owner_id = decode_uuid(owner)
    if owner_id == user_id:
        return DefaultWorkspaceForCourseEventOfUser.Response.FromDefaultWorkspace(
            None,
            False,
            await get_course_event_default(
                slug_or_course_event_id,
                db_session,
                user_id,
                model,
            ),
        )

    course_event_id = await DefaultWorkspaceForCourseEvent.ExtractCourseEventIDorThrow(
        slug_or_course_event_id, db_session
    )

    result = (
        await db_session.exec(
            select(Workspace.id, User.email)
            .join(User, Workspace.MatchToUser())
            .join(CourseEvent, Workspace.MatchToCourseEvent())
            .where(Workspace.kind == "work")
            .where(User.id == owner_id)
            .where(CourseEvent.id == course_event_id)
        )
    ).one_or_none()

    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User doesn't have a workspace.",
        )

    [workspace_id, owner_email] = result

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
        slug_or_course_event_id, db_session, owner_id, model, give_starter_files=False
    )
    if by_guest_link:
        owner_email = None
        default.course_event_description = ""

    return DefaultWorkspaceForCourseEventOfUser.Response.FromDefaultWorkspace(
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
        course_event_slug: str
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
                CourseEventSlug.slug,
                User,
                Workspace,
            )
            .join(CourseEvent, CourseEvent.MatchToCourse())
            .join(CourseEventSlug, CourseEventSlug.MatchToCourseEvent())
            .join(Workspace, Workspace.MatchToCourseEvent())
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
                course_event_slug=slug,
            )
        )

    return Subscribed.Response(byCourse=byCourse)
