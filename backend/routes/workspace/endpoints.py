from database.models.course import Course
from database.models.course_enrollment import CourseEnrollment
from database.models.course_event import CourseEvent, CourseEventSlug, WorkspaceConfig
from database.models.file_system import (
    StarterFile,
    StarterFileMetaData,
)
from database.models.user import User
from database.models.workspace import Workspace
from database.models.workspace_subscription import WorkspaceSubscription
from routes.dependencies import DBSessionDependency, UserIDDependency
from routes import roles
from routes.course_event import event_to_entry, CourseEventEntry
from llms.tutor.deployed import TUTOR
from utils.base58 import encode_uuid, decode_uuid
from uuid import UUID

from fastapi import APIRouter, HTTPException, status, Depends
from pydantic import BaseModel
from sqlmodel import col, select, and_
from sqlmodel.ext.asyncio.session import AsyncSession

from asyncio import gather

router = APIRouter(prefix="/workspace")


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


def tutor_settings_for(forced: str | None = None) -> TutorSettings:
    """Which tutor settings this sitting runs with: the configured model and
    its levels, unless `forced` names another.

    `forced` is a caller saying "this model, now" -- which is what somebody
    testing a model means. It is not written down anywhere: a model looked at
    for a minute is not what that student is running.
    """
    if forced is not None:
        if forced not in TUTOR.offered:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=(
                    f"no such model: {forced}."
                    f" Offered: {', '.join(TUTOR.offered)}"
                ),
            )
        """REFUSED RATHER THAN IGNORED. Somebody who mistypes a model name is
        testing a model, and silently handing them the configured one would have
        them read an answer from something other than what they think they are
        looking at -- which is the one failure this whole parameter exists to
        avoid."""
        return _running(forced)

    return _running(TUTOR.model)


class WorkspacesForEvent:
    class Request(BaseModel):
        event_id: str

    class Response(BaseModel):
        class Entry(BaseModel):
            id: str
            name: str
            shared: bool

        workspaces: list[Entry]


@router.get("/for-event", operation_id="workspaces.for_event")
async def get_workspaces_for_event(
    request: WorkspacesForEvent.Request = Depends(),
    *,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> WorkspacesForEvent.Response:
    query = (
        select(Workspace.id, Workspace.shared, Workspace.name)
        .join(WorkspaceSubscription, WorkspaceSubscription.MatchToWorkspace())
        .join(CourseEvent, Workspace.MatchToCourseEvent())
        .where(CourseEvent.id == decode_uuid(request.event_id))
        .where(WorkspaceSubscription.user_id == user_id)
    )
    result = await db_session.exec(query)

    response = WorkspacesForEvent.Response(workspaces=[])
    for id, shared, name in result.all():
        response.workspaces.append(
            WorkspacesForEvent.Response.Entry(
                id=encode_uuid(id), shared=shared, name=name
            )
        )

    return response


class GetWorkspace:
    class Request(BaseModel):
        workspace_id: str

    class Response(BaseModel):
        shared: bool
        peer_to_peer: bool
        public: str
        private: str
        name: str
        is_owner: bool
        config: WorkspaceConfig
        user_id: str
        readonly_filesystem: bool


@router.get("/", operation_id="workspace.get")
async def get_workspace(
    request: GetWorkspace.Request = Depends(),
    *,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> GetWorkspace.Response:
    query = (
        select(Workspace, WorkspaceSubscription.id)
        .join(
            WorkspaceSubscription,
            and_(Workspace.id == WorkspaceSubscription.workspace_id),
        )
        .where(Workspace.id == decode_uuid(request.workspace_id))
        .where(WorkspaceSubscription.user_id == user_id)
    )

    result = await db_session.exec(query)
    tuple = result.one_or_none()

    if tuple is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this resource, or it does not exist.",
        )

    workspace, subscription_id = tuple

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
        name: str

    class Response(GetWorkspace.Response):
        pass


@router.post("/create", operation_id="workspace.create")
async def create_workspace(
    request: CreateWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> CreateWorkspace.Response:
    # TODO: For extra security
    # - Check if the course event is in the future (which is not allowed unless the user has elevated permissions)
    course_event_id = decode_uuid(request.course_event_id)

    # TODO: Also check for course event blocks
    course_event_exists_and_user_has_access = (
        await db_session.exec(
            select(CourseEvent.id)
            .join(Course, CourseEvent.MatchToCourse())
            .join(CourseEnrollment, CourseEnrollment.MatchToCourse())
            .join(User, CourseEnrollment.MatchToUser())
            .where(User.id == user_id)
            .where(CourseEvent.id == course_event_id)
        )
    ).one_or_none() is not None

    if not course_event_exists_and_user_has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to access this resource.",
        )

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
    shared = workspace.shared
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
        shared=shared,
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

    class Response(GetWorkspace.Response):
        pass


@router.post("/subscribe", operation_id="workspace.subscribe")
async def subscribe_to_workspace(
    request: SubscribeToWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> SubscribeToWorkspace.Response:
    # TODO: For extra security
    # - Check if the workspace belongs to a course event in the future (which would not be allowed unless the user has elevated permissions)
    workspace_id = decode_uuid(request.workspace_id)

    result = (
        await db_session.exec(select(Workspace).where(Workspace.id == workspace_id))
    ).one_or_none()

    if result is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Workspace or owner not found.",
        )

    if result.user_id == user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to your own workspace. This should've happened on workspace creation.",
        )

    supports_peer_to_peer = await CourseEvent.Supports_Peer_to_Peer(
        db_session, result.course_event_id
    )
    config = await CourseEvent.Get_Config(db_session, result.course_event_id)
    is_shared = await Workspace.Is_Shared(db_session, workspace_id)
    # Students relative to THIS course: staffing another one changes nothing.
    course_id = await roles.course_of_event(db_session, result.course_event_id)
    subscriber_is_student = course_id is None or await roles.is_student_in(
        db_session, user_id, course_id
    )
    owner_is_student = course_id is None or await roles.is_student_in(
        db_session, result.user_id, course_id
    )

    if not is_shared:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to a non-shared workspace.",
        )

    if subscriber_is_student and not supports_peer_to_peer and owner_is_student:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot subscribe to another student's non-peer-to-peer workspace as a student.",
        )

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


class ShareWorkspace:
    class Request(BaseModel):
        workspace_id: str


@router.post(
    "/share", operation_id="workspace.share", status_code=status.HTTP_204_NO_CONTENT
)
async def share_workspace(
    request: ShareWorkspace.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
):
    workspace_id = decode_uuid(request.workspace_id)
    if not await Workspace.Is_Shared(db_session, workspace_id):
        workspace = (
            await Workspace.Get(db_session, lambda cls: cls.id == workspace_id)
        ).one_or_none()
        if workspace is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Workspace not found."
            )
        await workspace.share(db_session)


class GetWorkspaceParent:
    class Request(BaseModel):
        workspace_id: str

    class Response(CourseEventEntry):
        pass


@router.get("/parent", operation_id="workspace.parent")
async def getCourseEventParent(
    request: GetWorkspaceParent.Request = Depends(),
    *,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
) -> GetWorkspaceParent.Response:
    workspace_id = decode_uuid(request.workspace_id)
    event = (
        await db_session.exec(
            select(CourseEvent)
            .join(Workspace, Workspace.MatchToCourseEvent())
            .where(Workspace.id == workspace_id)
        )
    ).one_or_none()
    if event is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Course event parent not found.",
        )

    is_student = await roles.is_student_in(db_session, user_id, event.course_id)
    return GetWorkspaceParent.Response(**event_to_entry(event, is_student).model_dump())


class DefaultWorkspaceForCourseEvent:
    @classmethod
    async def ExtractCourseEventIDorThrow(
        cls,
        slug_or_course_event_id: str,
        db_session: AsyncSession,
    ):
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
            path: str
            content: str
            metadata: str | None

            @classmethod
            async def FromQuery(
                cls,
                course_event_id: UUID,
                db_session: AsyncSession,
            ):
                starter_files = (
                    await db_session.exec(
                        select(StarterFile, StarterFileMetaData)
                        .join(CourseEvent, StarterFile.MatchToCourseEvent())
                        .join(
                            StarterFileMetaData,
                            StarterFileMetaData.MatchToStarterFile(),
                            isouter=True,
                        )
                        .where(col(CourseEvent.id) == course_event_id)
                    )
                ).all()

                return [
                    cls(
                        path=file.path,
                        content=file.content,
                        metadata=meta.content if meta is not None else None,
                    )
                    for [file, meta] in starter_files
                ]

        workspace_id: str
        raw_workspace_id: UUID
        course_name: str  # TODO
        course_event_name: str
        workspace: GetWorkspace.Response
        new: bool
        starter_files: list["DefaultWorkspaceForCourseEvent.Response.StarterFile"]
        course_event_description: str
        encoded_user_id: str

        model: str | None = None
        """Which model answers questions in this workspace, or null for none.

        NULL IS NOT A DEFAULT, it is "this sitting was not given one" -- the
        tutor then answers with whatever it answers with, exactly as it did
        before a workspace could name a model. See `tutor_settings_for`, which
        is the one place that decides.
        """

        thinking: list[str] | None = None
        """The thinking levels `model` may be asked for, least first.

        SENT RATHER THAN LOOKED UP BY THE CLIENT, which is the whole reason
        this field exists. No two models offer the same levels -- one of them
        cannot be told to stop thinking at all -- so a panel drawing the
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
    course_event_id = await DefaultWorkspaceForCourseEvent.ExtractCourseEventIDorThrow(
        slug_or_course_event_id, db_session
    )

    workspace_result, course_result = await gather(
        db_session.exec(
            select(Workspace.id)
            .join(User, onclause=Workspace.MatchToUser())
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

    tutor = tutor_settings_for(forced=model)
    """Decided here rather than by the panel that draws the control.

    Which levels a model has is settled long before anybody opens a workspace,
    and the load that already carries the starter files and the course
    description can carry it too -- which is what spares the client a second
    round trip to find out. See `tutor_settings_for`.
    """

    if workspace_id is None:
        created = await create_workspace(
            CreateWorkspace.Request(
                course_event_id=encode_uuid(course_event_id), name="default"
            ),
            db_session,
            user_id,
        )

        return DefaultWorkspaceForCourseEvent.Response(
            workspace_id=created.public,
            workspace=created,
            course_name=course_name,
            course_event_name=course_event_name,
            raw_workspace_id=decode_uuid(created.public),
            new=True,
            starter_files=starter_files,
            course_event_description=course_event_description,
            encoded_user_id=encode_uuid(user_id),
            model=None if tutor is None else tutor.model,
            thinking=None if tutor is None else tutor.thinking,
        )
    else:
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


class DefaultWorkspaceForCourseEventOfUser:
    class Response(DefaultWorkspaceForCourseEvent.Response):
        email: str | None = None
        """email should only be None if this user is the owner"""

        readonly: bool = False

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
    """Access the default workspace of another user you subscribed to.

    `model` forces which model answers, exactly as it does on the route above
    -- and it is handed on to both of the calls below, so that looking at
    somebody else's workspace with a model named shows that model.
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

    default = await get_course_event_default(
        slug_or_course_event_id, db_session, owner_id, model
    )

    return DefaultWorkspaceForCourseEventOfUser.Response.FromDefaultWorkspace(
        owner_email, response.readonly_filesystem, default
    )


class SetWorkspaceReadonly:
    class Request(BaseModel):
        workspace_id: str
        readonly: bool


@router.post("/set-readonly", operation_id="workspace.set_readonly")
async def set_workspace_readonly(
    request: SetWorkspaceReadonly.Request,
    db_session: DBSessionDependency,
    user_id: UserIDDependency,
):
    workspace_id = decode_uuid(request.workspace_id)
    workspace = (
        await Workspace.Get(db_session, lambda cls: cls.id == workspace_id)
    ).one_or_none()
    if workspace is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Workspace not found."
        )
    if workspace.owner_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to modify this workspace.",
        )
    workspace.force_readonly_for_others = request.readonly
    await db_session.commit()


class Subscribed:
    class Workspace(BaseModel):
        owner_email: str
        is_owner: bool
        owner_encoded_id: str
        course_event_slug: str

    class Response(BaseModel):
        byCourse: dict[str, list["Subscribed.Workspace"]]  # keyed by course name


@router.get("/subscribed", operation_id="workspace.subscribed")
async def get_subscribed_workspaces(
    user_id: UserIDDependency,
    db_session: DBSessionDependency,
) -> Subscribed.Response:
    """Every workspace this user may move to from here."""
    rows = (
        await db_session.exec(
            select(
                Course.name,
                CourseEventSlug.slug,
                User,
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
    for course_name, slug, owner in rows:
        byCourse.setdefault(course_name, []).append(
            Subscribed.Workspace(
                owner_email=owner.email,
                is_owner=owner.id == user_id,
                owner_encoded_id=encode_uuid(owner.id),
                course_event_slug=slug,
            )
        )

    return Subscribed.Response(byCourse=byCourse)
