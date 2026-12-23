from database.models.course import Course
from database.models.user import User
from database.models.course_activity import CourseActivity
from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory

from sqlalchemy import CheckConstraint, Index, text
from sqlalchemy.schema import SchemaItem
from sqlmodel import Field, SQLModel, and_, select
from sqlmodel.ext.asyncio.session import AsyncSession

from abc import ABC as IsAbstractClass
from typing import ClassVar, Literal, TypedDict, get_args


WorkspaceKind = Literal["work", "course", "activity", "tutor", "memory"]
"""What a workspace's files are for, which is what it belongs to.

- `work`: one person's work in one activity (`activity_id`, `user_id`).
  The only kind that existed before, and the only kind people share and join.
- `course`: the course's own files, a syllabus or a guide (`course_id`).
- `activity`: one activity's own files (`activity_id`).
- `tutor`: the tutor's own files beside one person's conversation in one
  workspace (`for_workspace_id`, `user_id`): its notes and scratch work there.
- `memory`: notes every tutor of one person keeps across a course
  (`course_id`, `user_id`).

Who may read or write each is `routes/filesystems.py`, and nowhere else."""

WORKSPACE_KINDS: tuple[WorkspaceKind, ...] = get_args(WorkspaceKind)

SCOPES: dict[WorkspaceKind, frozenset[str]] = {
    "work": frozenset({"activity_id", "user_id"}),
    "course": frozenset({"course_id"}),
    "activity": frozenset({"activity_id"}),
    "tutor": frozenset({"for_workspace_id", "user_id"}),
    "memory": frozenset({"course_id", "user_id"}),
}
"""Which of the four scope columns each kind sets; the others are null. The
database holds every row to this (`workspaces_scope_check`)."""

SCOPE_COLUMNS = ("course_id", "activity_id", "for_workspace_id", "user_id")


class Scope(TypedDict, total=False):
    """A workspace's scope columns as keyword arguments, those `SCOPES` names
    for its kind. TYPED, so that `Workspace(kind=kind, name="", **scope)` is
    checked as the columns it sets, where a `dict[str, ID]` would be taken
    for any of the model's arguments."""

    course_id: ID
    activity_id: ID
    for_workspace_id: ID
    user_id: ID


def _scope_rule() -> str:
    """`SCOPES` as SQL: one clause per kind, naming every column."""
    clauses = []
    for kind, non_null_columns in SCOPES.items():
        conditions = " AND ".join(
            f"{column} IS {'NOT NULL' if column in non_null_columns else 'NULL'}"
            for column in SCOPE_COLUMNS
        )
        clauses.append(f"(kind = '{kind}' AND {conditions})")
    return " OR ".join(clauses)


def _one_per(kind: WorkspaceKind, *columns: str) -> Index:
    """At most one workspace of this kind per scope: one person's work per
    activity, one set of files per course, and so on. It is also what lets
    two requests that both find none both make it (`ON CONFLICT DO
    NOTHING`)."""
    return Index(
        f"ix_workspaces_one_{kind}",
        *columns,
        unique=True,
        postgresql_where=text(f"kind = '{kind}'"),
    )


class Workspace(
    Factory,
    tablename("plural"),
    table=True,
):
    """A file system: wsfs keeps its files under its id.

    `kind` says what it is for and the scope columns say whose it is (see
    `WorkspaceKind`); the database holds at most one of each kind per scope
    (`_one_per`). A `work` workspace is one person's files and tutor
    conversation in one activity, the only one they have there: `user_id`
    is its owner, and who else may open it is who holds a
    `WorkspaceSubscription` to it, which joining a shared one makes. Every
    other kind is opened by course role alone
    (`routes/filesystems.py`), so it has no subscriptions and is never shared.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        CheckConstraint(_scope_rule(), name="scope"),
        _one_per("work", "activity_id", "user_id"),
        _one_per("course", "course_id"),
        _one_per("activity", "activity_id"),
        _one_per("tutor", "for_workspace_id", "user_id"),
        _one_per("memory", "course_id", "user_id"),
    )

    kind: str = Field(
        default="work",
        nullable=False,
        sa_column_kwargs={"server_default": "work"},
        description="`work`, `course`, `activity`, `tutor` or `memory`: see `WorkspaceKind`.",
    )

    course_id: ID | None = ForeignKeyField(
        Course,
        nullable=True,
        description="The course, for a `course` or `memory` workspace.",
    )

    activity_id: ID | None = ForeignKeyField(
        CourseActivity,
        nullable=True,
        description="The activity, for a `work` or `activity` workspace.",
    )

    for_workspace_id: ID | None = ForeignKeyField(
        "workspaces",
        nullable=True,
        description="The workspace a `tutor` workspace sits beside.",
    )

    user_id: ID | None = ForeignKeyField(
        User,
        nullable=True,
        description="Whose it is: the owner of a `work` workspace, the person "
        "a `tutor` or `memory` workspace keeps notes for.",
    )

    shared: bool = Field(
        default=False,
        description="Whether the workspace is shared with other users.",
    )

    force_readonly_for_others: bool | None = Field(
        nullable=True,  # TODO: remove once all have been back-filled and make type only `bool`
        default=False,
        description="Whether or not the shared assets of the workspace can be edited by non-owners",
    )

    name: str = Field(nullable=False, description="The name of the workspace.")

    guest_link_hash: str | None = Field(
        default=None,
        nullable=True,
        unique=True,
        description="The SHA-256 (hex) of this workspace's live guest link's "
        "secret; null for none. The secret itself is never stored.",
    )
    """One live guest link at most: making another replaces it. See
    `routes/workspace/guest_links.py`."""

    async def share(self, session: AsyncSession, commit=True):
        """Share it, so others may join it. Nothing unshares a workspace."""
        self.shared = True
        if commit:
            await session.commit()

    @classmethod
    async def Is_Shared(
        cls, session: AsyncSession, workspace_id: ID, raise_on_not_found: bool = False
    ) -> bool:
        """Whether a workspace is shared; False for none, unless
        `raise_on_not_found`. Read from the database each time, so a share
        made by another server process counts at once
        (`test_a_share_made_elsewhere_counts_at_once`)."""
        query = select(Workspace.shared).where(Workspace.id == workspace_id)
        value = (await session.exec(query)).one_or_none()
        if value is None:
            if raise_on_not_found:
                raise ValueError(f"Workspace with id {workspace_id} not found.")
            return False
        return value

    @property
    def owner_id(self):
        """`user_id`, by what it means for a `work` workspace."""
        return self.user_id

    @classmethod
    def MatchToUser(cls):
        """The join condition to `User`: `.join(User, Workspace.MatchToUser())`."""
        return and_(cls.user_id == User.id)

    @classmethod
    def MatchToActivity(cls):
        """The join condition to `CourseActivity`."""
        return and_(cls.activity_id == CourseActivity.id)


class WithWorkspaceReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to a workspace."""

    workspace_id: ID = ForeignKeyField(
        Workspace,
        nullable=False,
        description="The id of the associated workspace.",
        ondelete="CASCADE",
    )
    """The id of the associated workspace."""

    @classmethod
    def MatchToWorkspace(cls):
        """The join condition to `Workspace`."""
        return and_(cls.workspace_id == Workspace.id)
