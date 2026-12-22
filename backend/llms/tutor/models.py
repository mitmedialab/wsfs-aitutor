"""The tutor's tables: what was asked, and what was answered.

Beside the file system's tables rather than among them: the file system knows
nothing of a tutor, and these point INTO it -- at an entry, an execution --
never the other way round. They share the file system's `wsfs_` prefix,
from `wsfs.models.name_table`.
"""

from __future__ import annotations

from typing import Any, ClassVar

from sqlalchemy import CheckConstraint, Index, UniqueConstraint
from sqlalchemy.sql.schema import SchemaItem
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import Field, SQLModel

from database.sqlmodel_utils.associations import ID, WithID, WithTime, ForeignKeyField
from wsfs.models import USERS, WORKSPACES, Entry, Execution, WithMintedID, name_table


# -- the tutor ------------------------------------------------------------------------
#
# A conversation is not a transaction. Nothing here changes an entry, takes a
# position, or presents a token, so none of it is in the event stream or the
# delta chain -- the same reasoning that put snapshots and executions in tables
# of their own, for the same reason.
#
# What it IS is a record of what somebody asked and what they were shown, which
# is worth as much as the ability to read it back later. So it is stored the way
# everything else here is stored: rows, not blobs, and no fact recorded twice.


class ChatQuestion(  # pyright: ignore[reportUnsafeMultipleInheritance]
    WithMintedID, WithTime, name_table("chat_questions"), table=True
):
    """One question put to the tutor.

    MINTED BY THE CLIENT, like every other id it originates. Asking is a round
    trip, a round trip can be lost, and a client that re-sends a question it
    already asked must be answered rather than asked twice -- which is exactly
    what a primary key it chose gives, at no cost.

    THE SNAPSHOT IS NULLABLE, and that is not sloppiness. A snapshot is itself a
    transaction the client sent moments earlier; it can be refused, for naming a
    version this server never issued, and a client that cannot reach the server
    at all has none to name. A tutor that answers from the question alone is
    worse than one that can see the workspace and much better than an error, so
    the column records that this question came with nothing to look at.
    """

    workspace_id: ID = ForeignKeyField(WORKSPACES)
    user_id: ID = ForeignKeyField(USERS)

    snapshot: ID | None = Field(default=None, nullable=True, index=True)
    """What the workspace looked like when this was asked, if anything did."""

    text: str = Field(nullable=False)

    kind: str = Field(default="question", nullable=False)
    """`question` when the person typed it, the only kind written here."""

    system: str | None = Field(default=None, nullable=True)
    """The caller's standing instructions for this question
    (`UserQuery.system`), as the model was given them, ahead of the
    conversation. Only course staff, platform admins and a development server
    may send them (`routes.ask`). KEPT, because an answer cannot be audited
    without what the model was told: a transcript that shows an innocent
    question and a full solution, and not the instruction that asked for it,
    is a transcript that lies."""

    context: str | None = Field(default=None, nullable=True)
    """What the caller sent with the question but not as its text
    (`UserQuery.context`) -- a nudge banner's account of why it asked, say.
    Anybody may send it; it goes to the model as part of the question, so it
    is kept for the same reason as `system`."""

    utc_offset: int | None = Field(default=None, nullable=True)
    """The clock the person was reading -- see `ActedRow.utc_offset`."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_wsfs_chat_questions_whose", "workspace_id", "user_id", "timestamp"),
    )
    """A transcript is read one person's at a time, newest first, and that
    is the only way it is ever read."""


class ChatAttachment(WithID, name_table("chat_attachments"), table=True):
    """One file that was on screen with a question (`UserQuery.files_on_screen`):
    a text file, a whiteboard or a structured document, each once however
    many panels showed it. The table keeps its old name.

    A ROW PER FILE, not a list on the question. The same argument as
    `WorkspaceSnapshot`: "which questions was this file on screen for" and "was this
    run ever shown to the tutor" are the questions worth asking of these, and
    each is an index on a column -- inside a JSON blob each is a scan of every
    question anybody ever asked.

    A NULL `execution_id` MEANS THE FILE WAS ON SCREEN WITH NO RUN SHOWN. A
    file on screen beside three runs in its terminal is three rows, all naming
    the same entry, and the file having been on screen is true of any of them.
    That is why the entry is named here as well as being reachable through the
    execution: the file is what was on screen, and the run is the extra.
    """

    message_id: ID = ForeignKeyField(ChatQuestion)
    entry_id: ID = ForeignKeyField(Entry)
    execution_id: ID | None = ForeignKeyField(Execution, nullable=True)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        Index("ix_wsfs_chat_attachments_message", "message_id"),
    )


class ChatAnswer(WithID, WithTime, name_table("chat_answers"), table=True):
    """What the tutor said back.

    ONE PER QUESTION, and written when the generation ENDS rather than when a
    client is listening. A person who asks and closes the tab has still asked,
    and the answer they paid for is theirs when they come back.

    A FAILURE IS ALSO AN ANSWER, recorded rather than dropped: a transcript that
    silently skips the turn where the model fell over reads as though the
    question was never asked.
    """

    message_id: ID = ForeignKeyField(ChatQuestion)
    workspace_id: ID = ForeignKeyField(WORKSPACES)
    user_id: ID = ForeignKeyField(USERS)

    text: str = Field(default="", nullable=False)
    """What was produced -- including a partial, when something went wrong
    halfway. Half an answer is still what the person was shown."""

    model: str = Field(default="", nullable=False)
    """Which model said it, because the transcript outlives the choice."""

    thinking_level: str | None = Field(default=None, nullable=True)
    """How hard it was asked to think, or null if nobody said.

    NULLABLE, AND THE NULLS ARE NOT ALL THE SAME THING. A row written before
    levels existed has one; so does a turn answered by a model with no levels
    to choose between. Neither is "it did not think" -- which is a level, and
    is spelled `off` -- and a column that defaulted to some word would erase
    the difference between a setting and the absence of one.

    A word from `ThinkingEffort` in `llms/tutor/tutor.py`, not a provider's: the four models
    here spell their levels four different ways, and a study reading this back
    needs one vocabulary to group by. See `llms/tutor/llm.py` for the translation.

    `default` IS ONE OF THOSE WORDS, and it means the provider was told
    nothing about thinking -- a question from a workspace with no panel,
    answered however that model answers when nobody asks. On Claude that is
    adaptive thinking at the model's own effort, which is also what every row
    that says `off` before 2026-09-24 actually got: until then `off` was sent
    as nothing, and since then it is sent as `disabled`.
    """

    failure: str | None = Field(default=None, nullable=True)
    """Null when it finished. Otherwise why it did not."""

    parts: list[dict[str, Any]] | None = Field(default=None, sa_type=JSONB, nullable=True)
    """The answer in order, when it was more than text: text runs and the
    tools the tutor used between them (a graph shown, a figure drawn, an
    edit to a whiteboard), each with what it was asked and what came back,
    and the round of the tool loop it was called in (`round`, from 0; absent
    in a part written before it was kept). Null for every plain answer --
    `text` alone is then the whole of it."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("message_id"),
    )
    """One answer per question. A second would not be a longer transcript,
    it would be two claims about what the tutor said."""


class ChatChoice(WithID, WithTime, name_table("chat_choices"), table=True):
    """What the person did with a change the tutor offered: applied it, or
    dismissed it.

    A change the tutor offers -- an edit, a new file, a change to a board or
    a document -- is a card with Apply and Dismiss, and nothing changes until
    the person presses one (`ProposedChange.svelte`). Which they pressed is
    kept here, so the card reads back as it was left. Without it, every
    reload offered the same change again.

    AGAINST THE QUESTION, NOT THE ANSWER, and in a table of its own rather
    than in the answer's `parts`. A card can be pressed while its answer is
    still being written, and the answer's row is written only when it ends
    (`ChatAnswer`); the question's row is there from the moment it was
    asked.

    NO `workspace_id` OR `user_id`: both are the question's, and only the
    person who asked it may say what they did with its answer (the route).
    """

    message_id: ID = ForeignKeyField(ChatQuestion)

    call: str = Field(nullable=False)
    """The tool call the card is for: its `id` among the answer's `parts`.
    A provider's own id, unique within one answer."""

    choice: str = Field(nullable=False)
    """`applied` or `dismissed`. Applied stays applied: a dismissal after it,
    from a tab that had not heard, does not undo a change made to a file."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("message_id", "call"),
        CheckConstraint("choice IN ('applied', 'dismissed')", name="applied_or_dismissed"),
    )
    """One choice per card."""


class ChatUsage(WithID, WithTime, name_table("chat_usage"), table=True):
    """What one answer cost in tokens, beside the answer it cost that much.

    Its own table, one row per answer, no workspace or user of its own --
    `ChatTiming` below says why, and this is the next measurement that
    docstring left room for. Every count is nullable because providers report
    different subsets, and a blank is the record that one did not say. Cached
    input is counted apart from the rest because it is billed at another rate.
    """

    answer_id: ID = ForeignKeyField(ChatAnswer)

    input_tokens: int | None = Field(default=None, nullable=True)
    """Input read at full price -- what was not served from a cache."""

    output_tokens: int | None = Field(default=None, nullable=True)
    """Everything produced, thinking included where the provider counts it."""

    cache_read_tokens: int | None = Field(default=None, nullable=True)
    cache_write_tokens: int | None = Field(default=None, nullable=True)

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("answer_id"),
    )
    """One count per answer, cascading with it, exactly as `ChatTiming`."""


class ChatTiming(WithID, WithTime, name_table("chat_timings"), table=True):
    """How long one answer took, beside the answer it took that long to give.

    ITS OWN TABLE RATHER THAN TWO MORE COLUMNS, though it is strictly one row
    per answer. `ChatAnswer` is what the TRANSCRIPT is read from -- see
    `Turn`, which hands the panel its text, its model and its level -- and how
    fast the model was is not something a person reading their conversation
    back should ever be served. Keeping it out of that row keeps the shape a
    client sees honest, and leaves somewhere obvious for the next measurement
    to go without touching what a transcript means.

    The cost is a join for anybody analyzing it, which is the right way round:
    the study reads this occasionally and deliberately, the panel reads the
    transcript constantly.

    NO `workspace_id`, AND NO `user_id`. Both are on the answer this names, so
    a copy here would be a second place for the same fact to live and the only
    thing it could ever do is disagree. The study joins to that row anyway --
    the model and the level it is comparing are there -- so the copy would not
    even save the join it was supposed to be for.

    That is the same shape `ChatAttachment` has, and the OPPOSITE of the
    study's rows below, which do carry their own. The difference is
    `ondelete`: those reference their episode with `None` because they are
    meant to outlive it, so without a workspace of their own they would be
    unreachable. This cascades with its answer and can never outlive it, so
    the way to the workspace is always there -- and deleting a workspace still
    reaches here, through the answer, without this table naming it.

    WHY MEASURE AT ALL. The whole point of a thinking level is that it trades
    waiting for quality, and a trade nobody measured is a claim rather than a
    finding -- these two numbers are the cost half of it, per model and per
    level. See `AnswerRecord` in `llms/tutor/tutor.py`, which is where they are taken.
    """

    answer_id: ID = ForeignKeyField(ChatAnswer)

    first_ms: int | None = Field(default=None, nullable=True)
    """Milliseconds from asking the provider to the first character shown.

    WHAT THE PERSON ACTUALLY WAITS FOR. The answer streams, so this is when
    the panel stops being empty -- which is the number a reader would call the
    response time, and it is not the one below.

    NULL WHEN NOTHING WAS EVER PRODUCED: a generation that failed before its
    first character has no such moment, and a zero would claim it answered
    instantly. See `total_ms`, which exists either way.
    """

    total_ms: int = Field(nullable=False)
    """Milliseconds from asking the provider until the answer ended.

    Ends when the stream does, whether that was the model finishing or
    something going wrong -- a failure has a duration too, and a study
    comparing models wants the time they spent failing as much as the rest.
    """

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("answer_id"),
    )
    """One measurement per answer, for the same reason there is one answer
    per question: a second would be a second claim about the same event.

    CASCADING -- and the one foreign key is what
    makes that enough. A timing describes an answer and nothing else, so
    with the answer gone there is no question it is still the answer to,
    and a workspace being deleted still reaches it: through the answer,
    which cascades from the workspace itself.
    """


class ChatPrefill(WithID, WithTime, name_table("chat_prefills"), table=True):
    """What went with one question before the tutor saw it, and what chose
    it (`llms/tutor/prefill.py`), beside the answer it went with.

    ITS OWN TABLE, as `ChatTiming` is and for its reasons: a measurement,
    read by whoever tunes the prefill, never by the transcript. One row per
    answer to a question the tutor was briefed for; none for a refusal.

    WHAT IT IS FOR: choosing a decider, its threshold and its deadline from
    what happened rather than from a guess. With `ChatTiming`, `ChatUsage`
    and the tool calls the answer made (`ChatAnswer.parts`), it says whether
    a read left out was needed (the tutor read it itself), and whether one
    sent was read again (`evals/reading.py`). Whether one sent and not read
    again was needed, nothing here can say.
    """

    answer_id: ID = ForeignKeyField(ChatAnswer)

    decider: str | None = Field(default=None, nullable=True)
    """The setting that named it (`jev`, `claude-haiku-5-5`); NULL for the rule alone."""

    model: str | None = Field(default=None, nullable=True)
    """Who answered, as they named themselves (`jev-1.14.0`)."""

    outcome: str = Field(nullable=False)
    """`rule` (no decider), `nothing to decide`, `decided`, `late` (past the
    deadline, so the rule alone went) or `failed` (likewise)."""

    milliseconds: int = Field(nullable=False)
    """The whole prefill: choosing and reading, before the tutor was asked."""

    decision_milliseconds: int | None = Field(default=None, nullable=True)
    """The decider alone; about the deadline when it was late."""

    rule: list[str] = Field(default_factory=list, sa_type=JSONB, nullable=False)
    """The rule's reads, as `prefill.Read.key` names them: `read_file main.py`."""

    probabilities: dict[str, float] = Field(default_factory=dict, sa_type=JSONB, nullable=False)
    """Every read the decider was asked about, to the probability it gave."""

    chosen: list[str] = Field(default_factory=list, sa_type=JSONB, nullable=False)
    """The reads it added."""

    error: str | None = Field(default=None, nullable=True)
    """Why it failed, when it did."""

    cost: float | None = Field(default=None, nullable=True)
    """What its provider said it cost, in dollars."""

    screen: dict[str, Any] | None = Field(default=None, sa_type=JSONB, nullable=True)
    """Where the person was, as the prefill chose from it
    (`prefill.screen_record`): the focused file, each file on screen with its
    editor's kind and size, the tabs behind, the files shown above a starter
    file, the rule's budget for text, and every read a decider would have
    been asked about. Paths and sizes, never contents. What tells the
    tutor's own reads apart (`evals/reading.py`): the question's rows name
    only the entries on screen. NULL in a row written before it was kept."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("answer_id"),
        CheckConstraint(
            "outcome IN ('rule', 'nothing to decide', 'decided', 'late', 'failed')", name="a_known_outcome"
        ),
    )
    """One per answer, cascading with it, as `ChatTiming`."""

TABLES: tuple[type[SQLModel], ...] = (
    ChatQuestion,
    ChatAttachment,
    ChatAnswer,
    ChatTiming,
    ChatUsage,
    ChatChoice,
    ChatPrefill,
)
"""Everything the tutor owns -- for create_all, or a migration. Its tables
point into the file system's, so creating them needs `wsfs.models.TABLES`
created first."""
