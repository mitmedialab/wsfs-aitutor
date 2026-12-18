from database.sqlmodel_utils.associations import ID, ForeignKeyField
from database.sqlmodel_utils.tablenames import tablename
from database.sqlmodel_utils.factory import Factory
from database.sqlmodel_utils.columns import PydanticAsJSONColumn

from pydantic import BaseModel, WithJsonSchema, field_validator
from sqlmodel import Column, Field, SQLModel, and_

from abc import ABC as IsAbstractClass
from typing import Annotated, Literal, Optional


Changes = Literal["never", "offer", "offer_or_apply"]
"""What the tutor may do to the student's work: nothing (it may only say
what it would change), offer each change as a card the student applies, or
also make it at once for a student who has switched on letting it."""

ThinkingLevel = Literal["off", "low", "medium", "high"]
"""A thinking level a course may offer: `ThinkingEffort` in `llms/tutor/tutor.py`,
without `default`, which is nobody's choice."""

NOT_SET = "Not set here"
"""What an unset setting says in the admin form, for a course and an activity
alike: an activity's falls to its course's, and a course's to the default,
which the form's description says. Not "the course's" in the choice itself:
on the course's own form that reads as itself."""


def _choice(value: str | bool | None, title: str) -> dict:
    """One choice in a form's drop-down: the value, its JSON type and what it
    is called."""
    kind = "null" if value is None else "boolean" if isinstance(value, bool) else "string"
    return {"type": kind, "enum": [value], "title": title}


def _text(title: str, description: str) -> dict:
    """A line of text a form may leave unset: drawn as a text field, opted in
    and out (see `frontend/suede.schemer/README.md`)."""
    return {
        "title": title,
        "description": description,
        "anyOf": [{"type": "string"}, {"type": "null"}],
        "default": None,
    }


# What the chat says when nobody has set it (`TutorConfig.chat_title`,
# `chat_description` and `chat_placeholder`): the empty chat's title and the
# line under it, and the empty question box's hint. Words that hold in every
# layout, the tutor alone with no file on screen included.
CHAT_TITLE = "Ask the tutor"
CHAT_DESCRIPTION = "It can read your files in this activity."
CHAT_PLACEHOLDER = "Ask a question…"


class TutorConfig(BaseModel):
    """How the tutor behaves, and what its chat says, set for a course and
    for each activity. An activity's setting holds over its course's, and a
    course's over the default; a setting left unset (None, or no levels) is
    not set there. Resolved for a workspace by `routes/tutor_settings.py`.

    How the tutor TEACHES is not here: that is prose, in the course's and the
    activity's `TUTOR.md` files (`llms/tutor/briefing.py`). These are the
    switches, and the few words the chat shows a student before they ask.

    Each field's JSON schema is written out (`WithJsonSchema`) so the admin
    form draws a choice for it, "not set" included, rather than a nullable
    field it cannot draw. Each choice is a one-value `enum` with its type
    (`_choice`) rather than a `const`: the form reads either as a choice, and
    the generated TypeScript client can only spell the first."""

    changes: Annotated[
        Optional[Changes],
        WithJsonSchema(
            {
                "title": "Changes to the student's work",
                "description": (
                    "Whether the tutor may change what the student is working on. Never: it "
                    "can only say what it would change. Offer: each change is a card the "
                    "student applies or dismisses. Offer, or apply when allowed: a student "
                    "may also let it change their work without asking. The default is the last."
                ),
                "oneOf": [
                    _choice(None, NOT_SET),
                    _choice("never", "Never"),
                    _choice("offer", "Offer each change"),
                    _choice("offer_or_apply", "Offer, or apply when the student allows it"),
                ],
                "default": None,
            }
        ),
    ] = None

    notes: Annotated[
        Optional[bool],
        WithJsonSchema(
            {
                "title": "The tutor keeps notes",
                "description": (
                    "Whether the tutor keeps its own files on each student: /tutor beside "
                    "their work in an activity and /memory across the course, which the student "
                    "can read. Off, it has neither, and cannot run files of its own. On by default."
                ),
                "oneOf": [
                    _choice(None, NOT_SET),
                    _choice(True, "On"),
                    _choice(False, "Off"),
                ],
                "default": None,
            }
        ),
    ] = None

    runs_code: Annotated[
        Optional[bool],
        WithJsonSchema(
            {
                "title": "The tutor runs code",
                "description": (
                    "Whether the tutor may run Python of its own, in the student's browser, to "
                    "check something or draw a figure. It never runs or changes the student's "
                    "own code either way. On by default."
                ),
                "oneOf": [
                    _choice(None, NOT_SET),
                    _choice(True, "On"),
                    _choice(False, "Off"),
                ],
                "default": None,
            }
        ),
    ] = None

    model: Annotated[
        Optional[str],
        WithJsonSchema(
            {
                "title": "Model",
                "description": "Which model answers. The default is the server's.",
                "type": ["string", "null"],
                "default": None,
            }
        ),
    ] = None
    """A model the server offers, by its provider's id. Any other is refused
    (`routes/settings_files.py`, `require_offered`), and the settings form
    offers these as its choices (`with_models`)."""

    thinking: Annotated[
        list[ThinkingLevel],
        WithJsonSchema(
            {
                "title": "Thinking levels offered",
                "description": (
                    "Which thinking levels students may choose between, of those the model has. "
                    "None ticked: not set here (every level the model has, by default)."
                ),
                "type": "array",
                "items": {"enum": ["off", "low", "medium", "high"]},
                "uniqueItems": True,
                "default": [],
            }
        ),
    ] = []
    """The levels offered, of those the model has; empty is not set. A level
    the model lacks is left out when the settings are resolved, and if none
    is left, every level it has is offered."""

    instructions: Annotated[
        Optional[list[str]],
        WithJsonSchema(
            {
                "title": "Instructions",
                "description": (
                    "The files that say how the tutor teaches, read in this order: paths in the "
                    "course's files (/course/...) or the activity's (/activity/...). A file that "
                    "isn't there yet is skipped. Not set: the course's list, or else "
                    "/course/TUTOR.md then /activity/TUTOR.md."
                ),
                "anyOf": [
                    {"type": "array", "items": {"type": "string"}},
                    {"type": "null"},
                ],
                "default": None,
            }
        ),
    ] = None
    """The paths of the files the tutor is taught by, in order (`briefing.
    instructions`); None is not set. Checked when a settings file is saved
    (`routes/settings_files.py`)."""

    chat_title: Annotated[
        Optional[str],
        WithJsonSchema(
            _text(
                "Empty chat's title",
                f'What the chat says before the first question is asked. "{CHAT_TITLE}" by default.',
            )
        ),
    ] = None
    """The empty chat's title; None is not set (`CHAT_TITLE`)."""

    chat_description: Annotated[
        Optional[str],
        WithJsonSchema(
            _text(
                "Empty chat's description",
                f'The line under that title. "{CHAT_DESCRIPTION}" by default.',
            )
        ),
    ] = None
    """The line under the empty chat's title; None is not set
    (`CHAT_DESCRIPTION`)."""

    chat_placeholder: Annotated[
        Optional[str],
        WithJsonSchema(
            _text(
                "Question box's hint",
                f'What the box a question is typed in says while it is empty. "{CHAT_PLACEHOLDER}" by default.',
            )
        ),
    ] = None
    """What the empty question box says; None is not set
    (`CHAT_PLACEHOLDER`)."""

    @field_validator("thinking")
    @classmethod
    def _least_first(cls, levels: list[ThinkingLevel]) -> list[ThinkingLevel]:
        """Each once, least first, however they were ticked."""
        order: list[ThinkingLevel] = ["off", "low", "medium", "high"]
        return [level for level in order if level in levels]


def with_models(schema: dict, offered_models: list[str]) -> dict:
    """`TutorConfig`'s JSON schema, or one holding it, with the models the
    server offers as the model field's choices: they are known only when the
    server runs, not when the class is written."""
    choices = {
        "title": "Model",
        "description": "Which model answers. The default is the server's.",
        "oneOf": [_choice(None, NOT_SET), *(_choice(name, name) for name in offered_models)],
        "default": None,
    }
    tutor_schema = schema.get("$defs", {}).get("TutorConfig", schema)
    tutor_schema["properties"]["model"] = choices
    return schema


class Course(Factory, tablename("plural"), table=True):
    """A course: people are enrolled in it (`CourseEnrollment`) and its
    activities are `CourseActivity`s. Its name is unique."""

    name: str = Field(
        unique=True,
        index=True,
        nullable=False,
        description="Human readable / display name of the course.",
    )

    description: Optional[str] = Field(description="A description of the course.")

    tutor_config: Optional[TutorConfig] = Field(
        default=None,
        sa_column=Column(PydanticAsJSONColumn(TutorConfig, none_as_null=False), nullable=True),
    )
    """How the tutor behaves across the course (`TutorConfig`); None for the
    defaults. Each activity's `WorkspaceConfig.tutor` holds over it."""

    def description_or_default(self) -> str:
        """The description, or a stock sentence naming the course."""
        return (
            self.description
            if self.description is not None
            else f"Intro tp python programming course called {self.name}"
        )


class WithCourseReference(SQLModel, IsAbstractClass):
    """A base class for models that have a reference to a course."""

    course_id: ID = ForeignKeyField(
        Course,
        nullable=False,
        description="The id of the associated course.",
    )
    """The id of the associated course."""

    @classmethod
    def MatchToCourse(cls):
        """The join condition to `Course`: `.join(Course, X.MatchToCourse())`."""
        return and_(cls.course_id == Course.id)
