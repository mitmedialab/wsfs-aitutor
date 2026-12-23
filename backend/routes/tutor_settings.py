"""How the tutor behaves in a workspace: its activity's settings, over its
course's, over the defaults.

ONE TUTOR, CONFIGURED. There is one tutor (`llms/tutor/briefing.py`); what
differs from one course or activity to the next is set here, as switches
(`TutorConfig`), and in the course's and the activity's `TUTOR.md`, as prose.
What is on the student's screen -- code, a board, a document -- decides only
which editor's tools come with a question, never how the tutor behaves.

| setting | default | set in |
| --- | --- | --- |
| `enabled` | on | the activity (`WorkspaceConfig.tutor_enabled`) |
| `changes` | `offer_or_apply` | the course, then the activity |
| `notes` | on | the course, then the activity |
| `runs_code` | on | the course, then the activity |
| `model`, `thinking` | the server's model, every level it has | the course, then the activity |
| `chat_title`, `chat_description`, `chat_placeholder` | `CHAT_TITLE` and the rest (`database/models/course.py`) | the course, then the activity |

A setting left unset in the activity is the course's, and one left unset in
the course is the default. Read from the database for every question and
every workspace load, so a change holds from the next one.

A workspace that belongs to no activity -- the course's own files -- has only
the course's settings. One that belongs to no course has the defaults.

THE TUTOR ANSWERS THE COURSE'S OWN PEOPLE (`answers`): anybody enrolled in
it, in any role, and platform admins. Somebody who came in by a guest link --
with no account, or with one but enrolled nowhere here -- may work in the
workspace, but has no tutor there: the workspace's load says so
(`routes/workspace/endpoints.tutor_shown`), the page draws no chat, and the
layout is the same without the tutor (`layout_for`). A question they send
anyway gets `NOT_A_MEMBER` instead of an answer, so a link passed around is
not a way to spend the course's model budget.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Sequence
from uuid import UUID

from fastapi import HTTPException, status
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

import mode
from database.models.course import (
    CHAT_DESCRIPTION,
    CHAT_PLACEHOLDER,
    CHAT_TITLE,
    Changes,
    Course,
    ThinkingLevel,
    TutorConfig,
)
from database.models.course_activity import CourseActivity
from database.models.workspace import Workspace
from llms.tutor.deployed import TUTOR
from routes import filesystems, roles

Catalog = Any
"""Which models there are and which levels each has: `llms/tutor/tutor.ITutor`'s
`model`, `offered_models`, `list_thinking_levels` and `find_default_level`. The deployed tutor (`TUTOR`)
unless a caller -- the tutor's routes, answering with another -- names its
own, so a question is checked against the tutor that will answer it."""

UNAVAILABLE = "The tutor is currently unavailable"
"""What a question is answered with when the tutor is off for its activity."""

NOT_A_MEMBER = "The tutor answers the people in this course, so it can't answer you here."
"""What a question is answered with when the asker is not in the course: a
guest, come by a guest link. See `answers`."""

DEFAULTS = TutorConfig(
    changes="offer_or_apply",
    notes=True,
    runs_code=True,
    chat_title=CHAT_TITLE,
    chat_description=CHAT_DESCRIPTION,
    chat_placeholder=CHAT_PLACEHOLDER,
)
"""Every setting as it is when nobody has set it. `model` and `thinking` are
left unset: the server's model, with every level it has."""

TEXTS = ("chat_title", "chat_description", "chat_placeholder")
"""The settings that are words the chat shows, not switches."""

DEFAULT_INSTRUCTIONS = ("/course/TUTOR.md", "/activity/TUTOR.md")
"""The files the tutor is taught by when neither the activity nor the course
lists any."""


@dataclass(frozen=True)
class TutorSettings:
    """How the tutor behaves in one workspace, every setting resolved."""

    enabled: bool
    """Whether it answers at all. Off, every question gets `UNAVAILABLE`."""

    changes: Changes
    """What it may do to the student's work. See `Changes`."""

    notes: bool
    """Whether it keeps `/tutor` and `/memory`."""

    runs_code: bool
    """Whether it may run Python of its own (`run_python`, `run_file`)."""

    model: str
    """Which model answers, unless somebody allowed to (`may_choose_model`)
    names another."""

    thinking_levels: tuple[str, ...]
    """The levels a question may ask that model for, least first. Empty: the
    model has no say, and no control is drawn."""

    course_id: UUID | None
    activity_id: UUID | None

    instructions: tuple[str, ...] = DEFAULT_INSTRUCTIONS
    """The files it is taught by, in order: the activity's list, else the
    course's, else `DEFAULT_INSTRUCTIONS` (`llms/tutor/briefing.instructions`)."""

    layout: str = "full"
    """What the student sees (`WorkspaceConfig.layout`). Somebody the tutor
    does not answer sees it without the tutor (`layout_for`)."""

    layout_file: str | None = None
    """The one file `file_and_chat` shows, as a path in the student's work
    (`main.py`, not `/activity/main.py`): the only file the tutor may change."""

    chat_title: str = CHAT_TITLE
    """What the empty chat says, before the first question."""

    chat_description: str = CHAT_DESCRIPTION
    """The line under `chat_title`."""

    chat_placeholder: str = CHAT_PLACEHOLDER
    """What the empty question box says."""


def merge_configs(*configs: TutorConfig | None) -> TutorConfig:
    """The settings of each, the later over the earlier: a field one leaves
    unset (None, or no levels) is the one before's."""
    result = TutorConfig()
    for config in configs:
        if config is None:
            continue
        for name in ("changes", "notes", "runs_code", "model", *TEXTS):
            value = getattr(config, name)
            if value is not None:
                setattr(result, name, value)
        if config.thinking:
            result.thinking = list(config.thinking)
        if config.instructions is not None:
            result.instructions = list(config.instructions)
    return result


def offered_levels(
    model: str, configured_levels: Sequence[ThinkingLevel], catalog: Catalog = None
) -> tuple[str, ...]:
    """The levels a question may ask `model` for: those configured that it
    has, or every one it has when none is configured or none of those is
    one of its -- a course set to `off` and later pointed at a model with no
    `off` still gets a choice, not none."""
    levels = tuple((catalog or TUTOR).list_thinking_levels(model))
    chosen_levels = tuple(level for level in levels if level in configured_levels)
    return chosen_levels or levels


async def activity_of(session: AsyncSession, workspace: Workspace) -> UUID | None:
    """The activity a workspace belongs to: its own, or the one of the work a
    `tutor` workspace is beside. None for a course's or a person's course-wide
    (`memory`) files."""
    if workspace.activity_id is not None:
        return workspace.activity_id
    if workspace.for_workspace_id is not None:
        return (
            await session.exec(
                select(Workspace.activity_id).where(col(Workspace.id) == workspace.for_workspace_id)
            )
        ).one_or_none()
    return None


async def tutor_settings(
    session: AsyncSession, workspace: Workspace, catalog: Catalog = None
) -> TutorSettings:
    """How the tutor behaves in `workspace`, from the database now."""
    catalog = catalog or TUTOR
    course_id = await filesystems.course_of(session, workspace)
    event_id = await activity_of(session, workspace)
    course_config = None
    if course_id is not None:
        course_config = (
            await session.exec(select(col(Course.tutor_config)).where(col(Course.id) == course_id))
        ).one_or_none()
    event_config = await CourseActivity.Get_Config(session, event_id) if event_id is not None else None
    resolved_config = merge_configs(DEFAULTS, course_config, None if event_config is None else event_config.tutor)
    model = (
        resolved_config.model
        if resolved_config.model is not None and resolved_config.model in catalog.offered_models
        else catalog.model
    )
    """A model the server no longer offers is the server's own, rather than
    every question refused over a setting nobody is looking at."""
    assert resolved_config.changes is not None and resolved_config.notes is not None and resolved_config.runs_code is not None
    assert resolved_config.chat_title is not None and resolved_config.chat_description is not None
    assert resolved_config.chat_placeholder is not None
    layout_config = event_config if workspace.kind == "work" else None
    """The layout shapes a student's own work only: the activity's, the
    course's and the tutor's files always open whole, or an activity set to
    `chat` would show the people editing `/activity` nothing but the tutor."""
    return TutorSettings(
        enabled=event_config is None or event_config.tutor_enabled,
        changes=resolved_config.changes,
        notes=resolved_config.notes,
        runs_code=resolved_config.runs_code,
        model=model,
        thinking_levels=offered_levels(model, resolved_config.thinking, catalog),
        course_id=course_id,
        activity_id=event_id,
        instructions=tuple(
            resolved_config.instructions if resolved_config.instructions is not None else DEFAULT_INSTRUCTIONS
        ),
        layout=layout_config.layout if layout_config is not None else "full",
        layout_file=_in_work(layout_config.layout_file) if layout_config is not None else None,
        chat_title=resolved_config.chat_title,
        chat_description=resolved_config.chat_description,
        chat_placeholder=resolved_config.chat_placeholder,
    )


def _in_work(path: str | None) -> str | None:
    """A starter file's path in the activity's files (`/activity/main.py`)
    as it is in a student's work (`main.py`)."""
    if path is None or not path.startswith("/activity/"):
        return None
    return path[len("/activity/") :]


async def tutor_settings_of(
    session: AsyncSession, workspace_id: UUID, catalog: Catalog = None
) -> TutorSettings | None:
    """`tutor_settings` for a workspace by its id; None if there is none."""
    workspace = await session.get(Workspace, workspace_id)
    return None if workspace is None else await tutor_settings(session, workspace, catalog)


async def may_choose_model(session: AsyncSession, user_id: UUID, settings: TutorSettings) -> bool:
    """Whether this person may ask another model than the one configured:
    course staff and platform admins, who try models out, and anybody on a
    development server. A student may not -- a course comparing two models
    has to know which one each student talked to."""
    if mode.dev_mode:
        return True
    if settings.course_id is None:
        return await roles.is_platform_admin(session, user_id)
    return await roles.may_administer_course(session, user_id, settings.course_id)


async def require_model(
    session: AsyncSession,
    user_id: UUID,
    settings: TutorSettings,
    model: str | None,
    catalog: Catalog = None,
) -> str:
    """The model to answer with: the configured one, or `model` when it is
    offered and this person may choose it. Refused rather than swapped: 422
    for a model the server does not offer, 403 for one this person may not
    choose -- somebody who names a model and gets another would read an
    answer from something other than what they think."""
    if model is None or model == settings.model:
        return settings.model
    offered_models = (catalog or TUTOR).offered_models
    if model not in offered_models:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"no such model: {model}. Offered: {', '.join(offered_models)}",
        )
    if not await may_choose_model(session, user_id, settings):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"This activity's tutor answers with {settings.model}.",
        )
    return model


def thinking_for(settings: TutorSettings, model: str, catalog: Catalog = None) -> tuple[str, ...]:
    """The levels a question may ask `model` for here: the configured ones
    when it is the configured model, or every level it has when somebody
    allowed to chose another."""
    return settings.thinking_levels if model == settings.model else tuple((catalog or TUTOR).list_thinking_levels(model))


LEVELS = ("off", "low", "medium", "high")
"""The levels a course may offer, least first."""


def level_for(
    settings: TutorSettings, model: str, asked_level: str | None, catalog: Catalog = None
) -> str | None:
    """The level a question is answered at: the one it asked for -- already
    checked to be offered -- or, for one that asked none, the model's own
    default; but where the course offers only some levels and that is not
    one of them, the nearest that is, the lesser on a tie, or the least for a
    default that is no level (`default`)."""
    if asked_level is not None:
        return asked_level
    catalog = catalog or TUTOR
    levels = thinking_for(settings, model, catalog)
    own = catalog.find_default_level(model)
    if not levels or tuple(levels) == tuple(catalog.list_thinking_levels(model)) or own in levels:
        return own
    if own not in LEVELS:
        return levels[0]
    rank = LEVELS.index(own)
    return min(levels, key=lambda one: (abs(LEVELS.index(one) - rank), LEVELS.index(one)))


def require_offered(config: TutorConfig) -> None:
    """Refuse (422) settings that name a model the server does not offer, as
    the admin routes store them: a typo would otherwise quietly answer with
    the server's own model (`tutor_settings`)."""
    if config.model is not None and config.model not in TUTOR.offered_models:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"no such model: {config.model}. Offered: {', '.join(TUTOR.offered_models)}",
        )


async def answers(session: AsyncSession, user_id: UUID, settings: TutorSettings) -> bool:
    """Whether the tutor answers this person here: anybody enrolled in the
    course, in any role, and platform admins. A workspace that belongs to no
    course has nobody to be a member of, and answers anybody who may open it.
    See the module's docstring."""
    if settings.course_id is None:
        return True
    if await roles.role_in_course(session, user_id, settings.course_id) is not None:
        return True
    return await roles.is_platform_admin(session, user_id)


WITHOUT_THE_TUTOR = {"chat": "full", "file_and_chat": "file"}
"""Each layout that has the tutor in it, as it is without: the tutor alone
is everything (`full`), and one file beside the tutor is that file alone
(`file`). `full` has nothing to take the tutor's place, and stays."""


def layout_for(settings: TutorSettings, answered: bool, reviewing: bool = False) -> str:
    """What the page shows this person of the workspace: the layout, or, for
    somebody the tutor does not answer (`answers`), the same without the
    tutor (`WITHOUT_THE_TUTOR`), since their page has none. `file` is only
    ever this: no setting names it.

    Course staff opening somebody else's work (`reviewing`) always get
    `full`: they came to see the work, and a layout of the tutor alone would
    hide it. In their own work they see the layout as a student would.

    Only the page's: the tutor's own limits (`llms/tutor/briefing.py`) go by
    `settings.layout`, as set."""
    if reviewing:
        return "full"
    return settings.layout if answered else WITHOUT_THE_TUTOR.get(settings.layout, settings.layout)
