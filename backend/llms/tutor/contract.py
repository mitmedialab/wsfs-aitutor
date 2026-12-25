"""The tutor's wire shapes: a question, its answer, and the transcript.

Split out of `wsfs/contract.py`, which keeps the file system's. The client's
types are still generated from both (`wsfs/generate_client.py`
mounts both routers), so neither side can drift without the build saying so.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field, model_validator

from utils.storable import storable
from wsfs.contract import ExecutionRecord, Occurrence


class Storable(BaseModel):
    """What a client sends to be kept: its text is made what the database can hold (`storable`)."""

    @model_validator(mode="before")
    @classmethod
    def _made_storable(cls, sent: Any) -> Any:
        return storable(sent)


# -- the tutor ------------------------------------------------------------------------


class EditorView(BaseModel):
    """What one file's editor showed when the person asked, as the tutor is
    told it.

    ONE SHAPE FOR EVERY EDITOR. A text editor says where the person is in
    the file and leaves the file to be read at the snapshot; a whiteboard
    or a structured document -- a flashcard deck, a beat, a notebook, a JSON
    file -- carries its own content, as it was on screen, because its
    editor holds more than the file says yet (unsaved typing) or says it
    another way (a board's items). Both are on screen the same way, side by
    side included, and the tutor is told about each.
    """

    kind: str = Field(max_length=40)
    """`code` for the text editor; `board` for a whiteboard; otherwise the
    structured document's format: `cards`, `beat`, `circuit`, `molecule`,
    `reading`, `notebook`, `json`, `settings`. A board brings the board's
    kit, any other structured document the document kit (`briefing.py`)."""

    visible_region: str | None = Field(default=None, max_length=500)
    """What the editor shows of the file, in a few words: the lines in
    view, where the cursor is, what is selected. Given by a text editor, so
    the tutor knows where the person is looking without a picture."""

    execution_ids: list[UUID] = Field(default_factory=list, max_length=50)
    """The runs the file's terminal shows, by id: named individually rather
    than "the last few", because what matters is what the person was looking
    at, and only they know that. Each run was recorded on its own when it
    ran (`frontend/src/lib/workspace/recording.ts`); this names them."""

    model_text: str | None = Field(default=None, max_length=1_000_000)
    """The editor's content as the model reads it: a structured document's
    JSON text as it is on screen, unsaved typing included; a board's items
    (`Summary` from `frontend/src/lib/editors/whiteboard/operations.ts`)
    as JSON. Absent for the text editor: the server reads the file at the
    snapshot."""

    description: str | None = Field(default=None, max_length=100_000)
    """A structured document in words, as its editor shows it."""

    picture_sha256: str | None = Field(default=None, max_length=64)
    """The sha256 of a PNG of the board or the editor, taken and stored as
    one of the workspace's loose blobs as they asked. Null when none could be
    taken, or the board is empty. The model is shown a board's with the
    question when the board holds handwriting, and otherwise only when it
    asks for it (`screen.py`)."""


class ScreenFile(BaseModel):
    """One file on the person's screen as they asked, and what its editor
    showed. Every panel showing one counts, side by side included; a file
    shown twice is here once."""

    entry: UUID
    path: str = Field(max_length=1_000)
    """The file's path as the person sees it, to name it by. The tutor's
    reads find files by path, at the snapshot; its board and document tools
    take it as `file_path`."""

    editor: EditorView


class ToolAnswer(Storable):
    """What the browser says back after doing what the tutor asked of it."""

    ok: bool = True
    text: str = Field(default="", max_length=32_000)
    """What happened, in words the model reads: printed output, an error,
    the board's summary."""
    images: list[str] = Field(default_factory=list, max_length=8)
    """sha256 of pictures the model should see (a figure, the board),
    stored as the workspace's loose blobs first."""
    data: dict[str, Any] | None = None
    """Anything structured worth keeping beside the call: ids made, and so on."""


class UserQuery(Storable):
    """A question, and everything needed to answer it in context."""

    message_id: UUID
    """Minted by the client, so asking twice is answered rather than asked
    twice -- the same reason every other id here is."""

    text: str = Field(min_length=1, max_length=32_000)

    workspace_snapshot_id: UUID | None = None
    """The id of ONE snapshot of the whole workspace, as it stood when this
    was asked: every file's version, unsaved typing included.

    Nullable because a snapshot is a transaction like any other and can be
    refused, or never sent at all. See `ChatQuestion.snapshot`. Without one,
    the text editors' files are not on screen for the tutor: nothing names
    what they held.
    """

    files_on_screen: list[ScreenFile] = Field(default_factory=list, max_length=50)
    """Every file visible on the person's screen, side-by-side panels
    included, each once, with what its editor showed: text files, boards and
    structured documents alike. See `ScreenFile`."""

    focused_path: str | None = Field(default=None, max_length=1_000)
    """The path of the panel the person last worked in: one of the files on
    screen. A label, as `ScreenFile.path` is: the tutor is told which one it
    is, and it is the board or the document a tool means when it names none
    and more than one of its kind is on screen (`resolveFilePath` in
    `frontend/src/lib/tutor/screen-files.ts`)."""

    background_tab_paths: list[Annotated[str, Field(max_length=1_000)]] = Field(default_factory=list, max_length=100)
    """The paths of the other files open in tabs, behind the ones on screen.
    Named only: the tutor reads one if it needs to."""

    offset: int | None = None

    system: str | None = Field(default=None, min_length=1, max_length=32_000)
    """Standing instructions for this question, ahead of the conversation.

    OPTIONAL AND PER-QUESTION. The tutor has a system prompt of its own and
    this does not replace it -- it is said after it and before anything that
    was ever asked, which is where a caller with something extra to say about
    THIS workspace belongs: an agent, or a host embedding the workspace.

    NOT HOW TO TEACH. That is the course's and the activity's, in their
    `TUTOR.md`, which the server reads itself (`briefing.py`); the app sends
    nothing here. Said before the kits and those instructions, so where they
    differ the course's hold.

    NOT WRITTEN DOWN, deliberately. What a transcript holds is what was said
    to and by the tutor, and instructions nobody uttered are neither. A caller
    that wants the same standing instructions on the next question sends them
    again, exactly as it sends the files again -- see `screen.describe_screen` for
    the same rule and the same reason: the copy carried forward is the one
    that is out of date.
    """

    context: str | None = Field(default=None, min_length=1, max_length=32_000)
    """What goes with this question rather than ahead of the conversation:
    the problem the person is on, a page they have open.

    APART FROM `system` SO THAT `system` CAN STAY THE SAME. A provider reads a
    prompt back from its cache only when it begins exactly as the last one
    did, and the system prompt is where every question begins -- so anything
    that differs by file or by page would spoil that for the whole
    conversation behind it. This is said after the files, on this question
    only, and is not written down, for the same reasons `system` is not.
    """

    model: str | None = Field(default=None, min_length=1, max_length=200)
    """Which model should answer this one, by the name its provider gives it.

    OPTIONAL, AND ABSENT MEANS THE DEFAULT -- so every caller that never heard
    of this asks exactly what it always asked.

    A NAME FROM A LIST, not any string: the tutor says which ones it will
    answer as, and a question naming anything else is refused outright rather
    than tried. A plain `str` here rather than a union of the four, because
    which models exist is `llm.py`'s business and a contract that spelled them
    would have to be reissued to add one.

    WRITTEN DOWN, unlike `system` above, and the difference is not
    inconsistency: an instruction is something a caller said, while this is
    what said the answer. `ChatAnswer.model` is where it lands, which is
    what makes two answers to the same question tellable apart afterwards.
    """

    thinking_level: str | None = None
    """How hard the model should think before answering this one.

    One of the words the tutor offers for the chosen model -- see the models
    route, which is where a client finds out which those are, since no two
    models offer the same set. Absent means that model's own default, which is
    the fastest it has.

    NOT ANY LEVEL, BUT ONE THAT MODEL HAS. `off` is a real setting and is not
    the same as saying nothing; a model that has no `off` (see `Offer`)
    simply does not offer it, and asking anyway is refused rather than
    quietly rounded -- see the route. A caller holding a level from a
    configuration rather than from somebody's click should move it to a
    supported one BEFORE sending, which is what the panel does.

    WRITTEN DOWN beside the model, and for the same reason: two answers that
    differ only in how long the model was allowed to think are otherwise
    indistinguishable afterwards.
    """


class SentRead(BaseModel):
    """One read that went with a question before the tutor saw it, made as
    its own tool would have made it at the question's snapshot
    (`ChatPrefillRead`): a file's contents, a board's or a document's
    picture (or an image file), or what a run printed. Which file, and
    which run, by id: what it gave is read back from the snapshot, the
    run's record and the question's pictures, never stored again."""

    entry: UUID
    execution: UUID | None = None
    """The run whose output went (`read_run_output`); null for any other read."""
    picture: bool = False
    """A picture rather than the contents: a board's or a document's as
    the person asked, or an image file read whole."""


class QueryReceipt(BaseModel):
    """Where to listen for the answer.

    The message id comes back too, though the client minted it: a client that
    asked twice is told which question this is the answer to, rather than
    having to assume.
    """

    message_id: UUID
    token: str
    sent: list[SentRead] | None = None
    """What went with the question (`Turn.sent`); null for a question the
    tutor was not briefed for, such as one refused."""


class ScreenFileRecord(BaseModel):
    """A file that was on screen with an earlier question, and the runs its
    terminal showed, as the transcript reads them back (`ChatAttachment`)."""

    entry: UUID
    executions: list[ExecutionRecord] = Field(default_factory=list)
    editor: str | None = None
    """The editor that showed it (`EditorView.kind`); null in a row kept
    before it was."""
    focused: bool = False
    """The panel the person last worked in."""
    picture: str | None = None
    """For a board or a document, the sha256 of the picture of it taken as
    they asked: one of the workspace's loose blobs."""


Choice = Literal["applied", "dismissed"]
"""What a person did with a change the tutor offered them as a card."""

CutShort = Literal["stopped", "interrupted"]
"""How an answer ended that neither finished nor failed: `stopped` by the
person who asked, or `interrupted` by the server going away."""


class Turn(BaseModel):
    """One exchange, as the panel reads it back."""

    message_id: UUID
    at: Occurrence
    text: str
    workspace_snapshot_id: UUID | None = None
    files_on_screen: list[ScreenFileRecord] = Field(default_factory=list)
    answer: str | None = None
    """What the tutor said, whole or cut off; null while it is saying it."""
    failure: str | None = None
    """What to tell the student, if it went wrong (`FAILED`)."""
    cut_short: CutShort | None = None
    """How it ended, if it neither finished nor failed."""
    token: str | None = None
    """Where to hear the answer (`QueryReceipt.token`) while it is being
    given: for a page loaded meanwhile, or another tab."""
    model: str | None = None
    thinking_level: str | None = None
    """How hard that model was asked to think, or null if nobody said -- see
    `ChatAnswer.thinking_level` for why those nulls are not all one thing."""
    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools. See `ChatAnswer.parts`."""
    choices: dict[str, Choice] = Field(default_factory=dict)
    """What the person did with each change the answer offered, by the
    tool call's `id` among `parts`: applied or dismissed. A change they have
    done neither with is not here. See `ChatChoice`."""
    tabs_behind: list[UUID] = Field(default_factory=list)
    """The files open in tabs behind those on screen, by entry: named to
    the tutor, not shown."""
    sent: list[SentRead] | None = None
    """What went with the question besides being named: each read the
    prefill made, the rule's first (`ChatPrefillRead`); null when nothing
    was kept: an answer not yet written, or one refused."""


class CardChoice(BaseModel):
    """The person pressed Apply (and it worked) or Dismiss on a card the
    tutor offered. See `ChatChoice`."""

    message_id: UUID
    """The question whose answer offered the change."""
    call: str = Field(min_length=1, max_length=200)
    """The tool call the card is for: its `id` among the answer's parts."""
    choice: Choice


class Transcript(BaseModel):
    turns: list[Turn]
    """Newest first, like every other paged read here."""

    more: bool
    """Whether there is anything older. See `History.more`."""


FAILED = "Something went wrong on our side. Ask again in a moment, and tell your teacher if it keeps happening."
"""What a student is told of an answer that failed, whatever failed it. The
provider's own words (an account out of credit, a rejected key, a page of JSON)
are for whoever runs this: `ChatAnswer.failure`, and the log."""


def describe_failure(failure: str | None) -> str | None:
    """`failure` as the student who asked is told of it."""
    return None if failure is None else FAILED


class AnswerEvent(BaseModel):
    """One line of the answer stream.

    TWO KINDS, and the second is not a courtesy. A delta is a piece; `end`
    carries the whole text and whatever went wrong, so a client that joined
    late, missed a frame, or wants to check what it assembled has the answer
    itself rather than only the pieces of it.
    """

    type: Literal["delta", "end", "tool", "tool_result"]
    delta: str = ""
    text: str = ""
    failure: str | None = None
    """What to tell the student, if it went wrong (`FAILED`)."""
    cut_short: CutShort | None = None
    tool: dict[str, Any] | None = None
    """For `tool`: a call the tutor made -- `{id, name, input, client}`, and
    when `client` is true the browser is to do it and post a `ToolAnswer`.
    For `tool_result`: `{id, ok, text, images, data}`."""


