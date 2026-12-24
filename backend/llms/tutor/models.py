"""The tutor's tables: what was asked, and what was answered.

Beside the file system's tables rather than among them: the file system knows
nothing of a tutor, and these point INTO it -- at an entry, an execution --
never the other way round. They share the file system's `wsfs_` prefix,
from `wsfs.models.name_table`.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, ClassVar

from sqlalchemy import REAL, TIMESTAMP, CheckConstraint, Index, UniqueConstraint
from sqlalchemy.sql.schema import SchemaItem
from sqlalchemy.dialects.postgresql import JSONB
from sqlmodel import Field, SQLModel

from database.sqlmodel_utils.associations import ID, WithID, WithTime, ForeignKeyField, TimestampField, now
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

    workspace_id: ID = ForeignKeyField(WORKSPACES, index=False)  # led by a unique or composite index, which serves as its index
    user_id: ID = ForeignKeyField(USERS)

    snapshot: ID | None = Field(default=None, nullable=True)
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
    """One file that was in front of the person with a question: on screen
    (`UserQuery.files_on_screen`) -- a text file, a whiteboard or a
    structured document, each once however many panels showed it -- or
    open in a tab behind (`UserQuery.background_tab_paths`). What the
    tutor was TOLD of: each is named to it, the ones on screen with a line
    about what their editor showed (`screen.describe_screen`). What it was
    GIVEN of them, besides, is the prefill's (`ChatPrefillRead`). The table
    keeps its old name.

    A ROW PER FILE, not a list on the question. The same argument as
    `WorkspaceSnapshot`: "which questions was this file on screen for" and "was this
    run ever shown to the tutor" are the questions worth asking of these, and
    each is an index on a column -- inside a JSON blob each is a scan of every
    question anybody ever asked.

    BY ENTRY, NEVER BY PATH, AND NEVER WHAT IT HELD. The question's snapshot
    (`ChatQuestion.snapshot`) names the version of every file the person
    had, drafts included, so the file's name and text as they asked are read
    from there, and stored nowhere twice.

    A NULL `execution_id` MEANS THE FILE WAS ON SCREEN WITH NO RUN SHOWN. A
    file on screen beside three runs in its terminal is three rows, all naming
    the same entry, and the file having been on screen is true of any of them.
    That is why the entry is named here as well as being reachable through the
    execution: the file is what was on screen, and the run is the extra.
    """

    message_id: ID = ForeignKeyField(ChatQuestion)
    entry_id: ID = ForeignKeyField(Entry)
    execution_id: ID | None = ForeignKeyField(Execution, nullable=True)

    editor: str | None = Field(default=None, nullable=True, max_length=40)
    """The editor it was on screen in (`EditorView.kind`: `code`, `board`,
    `cards`, ...); NULL for a file open in a tab behind, which no editor
    showed."""

    focused: bool = Field(default=False, nullable=False)
    """The panel the person last worked in (`UserQuery.focused_path`)."""

    picture: str | None = Field(default=None, nullable=True, max_length=64)
    """For a board or a document: the sha256 of the picture of it taken as
    they asked (`EditorView.picture_sha256`), one of the workspace's loose
    blobs. What the tutor is shown when it looks at it, and the only record
    of a board's items as they were on screen."""


class ChatAnswer(WithID, WithTime, name_table("chat_answers"), table=True):
    """What the tutor said back.

    ONE PER QUESTION, and written when the generation ENDS rather than when a
    client is listening. A person who asks and closes the tab has still asked,
    and the answer they paid for is theirs when they come back. What has been
    said until then is `ChatSaidSoFar`'s.

    A FAILURE IS ALSO AN ANSWER, recorded rather than dropped: a transcript that
    silently skips the turn where the model fell over reads as though the
    question was never asked.
    """

    message_id: ID = ForeignKeyField(ChatQuestion, index=False)  # the unique constraint's index is its index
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
    """Why it went wrong, when it did."""

    cut_short: str | None = Field(default=None, nullable=True)
    """How it ended, when it neither finished nor failed (`CutShort`):
    `stopped`, by the person who asked, or `interrupted`, by the server going
    away. The text is then what had been said. Null for one that finished, and
    for one that failed, which says why."""

    parts: list[dict[str, Any]] | None = Field(default=None, sa_type=JSONB, nullable=True)
    """The answer in order, when it was more than text: text runs and the
    tools the tutor used between them (a graph shown, a figure drawn, an
    edit to a whiteboard), each with what it was asked and what came back,
    and the round of the tool loop it was called in (`round`, from 0).
    Null for every plain answer -- `text` alone is then the whole of it.

    NOTHING IN IT IS KEPT TWICE (`kept.py`): a text run is its `length`, cut
    from `text` again when read; a read of a file or a run keeps its first
    line and what it read by id (`by_reference`), and is made again from the
    workspace when someone opens it."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("message_id"),
        CheckConstraint("cut_short IN ('stopped', 'interrupted')", name="stopped_or_interrupted"),
    )
    """One answer per question. A second would not be a longer transcript,
    it would be two claims about what the tutor said."""


class ChatSaidSoFar(name_table("chat_said_so_far"), table=True):
    """What has been said of an answer that is still being given: about a
    second of it a row (`recording.py`).

    EMPTY OF ANY ANSWER THAT HAS ENDED. The commit that writes the answer
    (`ChatAnswer`) takes its rows out, so what is here when the server starts
    is what the last one was in the middle of when it died.

    ONLY EVER ADDED TO, a row for what is new since the last. One row
    rewritten each second would write the whole answer again every time.
    """

    message_id: ID = Field(primary_key=True, foreign_key=f"{ChatQuestion.Get_Tablename()}.id", ondelete="CASCADE", nullable=False)

    position: int = Field(primary_key=True, nullable=False)
    """0 for the row written with the question, which says who is asked. After
    it, one more than the pieces of the answer (`Generation.pieces`) that were
    kept before this row's first, so that one kept twice is one row."""

    said: dict[str, Any] = Field(sa_type=JSONB, nullable=False)
    """`pieces`, the words and tool events new in this row, and what the whole
    answer had come to by then: see `recording.Recorder`."""

    timestamp: datetime = Field(sa_type=TIMESTAMP(timezone=True), nullable=False, default_factory=now)  # pyright: ignore[reportArgumentType]
    """When it was kept. Not indexed: these are only read by question."""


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

    message_id: ID = ForeignKeyField(ChatQuestion, index=False)  # led by a unique or composite index, which serves as its index
    timestamp: datetime = TimestampField(index=False)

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

    answer_id: ID = ForeignKeyField(ChatAnswer, index=False)  # the unique constraint's index is its index

    input_tokens: int | None = Field(default=None, nullable=True)
    """Input read at full price -- what was not served from a cache."""

    output_tokens: int | None = Field(default=None, nullable=True)
    """Everything produced, thinking included where the provider counts it."""

    cache_read_tokens: int | None = Field(default=None, nullable=True)
    cache_write_tokens: int | None = Field(default=None, nullable=True)

    thinking_tokens: int | None = Field(default=None, nullable=True)
    """How many of `output_tokens` were thinking. This and the next are null
    as well for an answer given before they were kept."""

    cache_write_1h_tokens: int | None = Field(default=None, nullable=True)
    """How many of `cache_write_tokens` were written to last an hour, at a
    higher price (`llms/prices.py`). The rest last five minutes."""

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
    unreachable. This holds its answer in place (`RESTRICT`) and can never
    outlive it, so the way to the workspace is always there.

    WHY MEASURE AT ALL. The whole point of a thinking level is that it trades
    waiting for quality, and a trade nobody measured is a claim rather than a
    finding -- these two numbers are the cost half of it, per model and per
    level. See `AnswerRecord` in `llms/tutor/generation.py`, which is where they are taken.
    """

    answer_id: ID = ForeignKeyField(ChatAnswer, index=False)  # the unique constraint's index is its index
    timestamp: datetime = TimestampField(index=False)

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

    ONE FOREIGN KEY IS ENOUGH. A timing describes an answer and nothing else,
    and the answer can't be deleted from under it.
    """


class ChatPrefill(WithID, WithTime, name_table("chat_prefills"), table=True):
    """What chose the reads that went with one question before the tutor
    saw it (`llms/tutor/prefill.py`), beside the answer it went with. The
    reads themselves are `ChatPrefillRead`'s.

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

    answer_id: ID = ForeignKeyField(ChatAnswer, index=False)  # the unique constraint's index is its index
    timestamp: datetime = TimestampField(index=False)

    decider: str | None = Field(default=None, nullable=True)
    """The setting that named it (`openrouter:...`, `jev`); NULL for the rule alone."""

    model: str | None = Field(default=None, nullable=True)
    """Who answered, as they named themselves."""

    outcome: str = Field(nullable=False)
    """`rule` (no decider), `nothing to decide`, `decided`, `late` (past the
    deadline, so the rule alone went) or `failed` (likewise)."""

    milliseconds: int = Field(nullable=False)
    """The whole prefill: choosing and reading, before the tutor was asked."""

    decision_milliseconds: int | None = Field(default=None, nullable=True)
    """The decider alone; about the deadline when it was late."""

    text_budget: int = Field(nullable=False)
    """The rule's budget for text files on screen, in characters
    (`prefill.Settings.most_text`): what decided which of them went whole."""

    error: str | None = Field(default=None, nullable=True)
    """Why it failed, when it did."""

    cost: float | None = Field(default=None, nullable=True)
    """What its provider said it cost, in dollars."""

    __table_args__: ClassVar[tuple[SchemaItem, ...]] = (
        UniqueConstraint("answer_id"),
        CheckConstraint(
            "outcome IN ('rule', 'nothing to decide', 'decided', 'late', 'failed')", name="a_known_outcome"
        ),
    )
    """One per answer, cascading with it, as `ChatTiming`."""


class ChatPrefillRead(WithID, name_table("chat_prefill_reads"), table=True):
    """One read the prefill made for a question, or that a decider was
    asked about: what the tutor was GIVEN with it, beside what it was told
    of (`ChatAttachment`).

    BY ENTRY, NEVER BY PATH, AND NEVER WHAT IT HELD. A read is made at the
    question's snapshot, exactly as the tutor's own tool would make it, so
    what it gave is read back from there: the file's text at the version the
    person had, a run's output from its `Execution`, a board's or a
    document's picture from the question's row for it (`ChatAttachment.picture`).

    WHICH READ, from three columns: `execution_id` set, what that run
    printed (`read_run_output`); `picture`, a board's or a document's
    picture, or an image file; otherwise the file's contents (`read_file`).

    ONLY READS THAT WENT OR WERE ASKED ABOUT: the rule's, and every
    candidate a decider was put (`prefill.candidates`). What a decider was
    never asked about is not kept, a decider or not: the candidates are
    found again from the screen whenever they are wanted.
    """

    prefill_id: ID = ForeignKeyField(ChatPrefill)
    entry_id: ID = ForeignKeyField(Entry)
    execution_id: ID | None = ForeignKeyField(Execution, nullable=True)

    picture: bool = Field(default=False, nullable=False)

    rule: bool = Field(default=False, nullable=False)
    """Sent by the rule, whatever any decider said."""

    sent: bool = Field(nullable=False)
    """Whether it went with the question: the rule's always; a decider's
    when it was at or above the threshold and fitted."""

    probability: float | None = Field(default=None, sa_type=REAL, nullable=True)
    """What a decider gave it; NULL for the rule's, and for a candidate a
    decider did not answer about (it was late, or failed)."""


TABLES: tuple[type[SQLModel], ...] = (
    ChatQuestion,
    ChatAttachment,
    ChatAnswer,
    ChatSaidSoFar,
    ChatTiming,
    ChatUsage,
    ChatChoice,
    ChatPrefill,
    ChatPrefillRead,
)
"""Everything the tutor owns -- for create_all, or a migration. Its tables
point into the file system's, so creating them needs `wsfs.models.TABLES`
created first."""
