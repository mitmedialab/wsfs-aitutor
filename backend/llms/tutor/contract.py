"""The tutor's wire shapes: asking, hearing, and the transcript.

Split out of `wsfs/contract.py`, which keeps the file system's. The client's
types are still generated from both (`wsfs/generate_client.py`
mounts both routers), so neither side can drift without the build saying so.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, Field

from wsfs.contract import Executed, Occurrence


# -- the tutor ------------------------------------------------------------------------


class Attaching(BaseModel):
    """One file put in front of the tutor, and which of its runs came too."""

    entry: UUID
    executions: list[UUID] = Field(default_factory=list, max_length=50)
    """Named individually rather than "the last few", because what matters is
    what the person was looking at, and only they know that."""

    path: str | None = Field(default=None, max_length=1_000)
    """The file's path as the person sees it, to name it by. A label only:
    the tutor's reads find files by path themselves, at the snapshot."""

    seen: str | None = Field(default=None, max_length=500)
    """What the file's editor shows of it, in a few words: the lines in view,
    where the cursor is, what is selected. Given by the editor, so the tutor
    knows where the person is looking without a picture."""


class BoardShown(BaseModel):
    """A whiteboard the person had open when they asked: a short description
    of every shape on it, and a picture of it, both as they were then.

    SENT WHOLE ONLY WHEN SMALL. The question tells the tutor what the board
    is and how many items of each kind it holds, and carries the items of a
    small board, and the picture of one with handwriting on it; the tutor
    reads the rest with `read_board` (`screen.py`), which answers from this.

    PRESENT ONLY WHEN A BOARD IS OPEN, and its presence is what turns on the
    board's tools (graphs, figures, editing the board), beside the workspace
    tools every question is offered (`workspace.py`).
    """

    entry: UUID | None = None
    path: str = Field(default="", max_length=1_000)
    summary: dict[str, Any] = Field(default_factory=dict)
    """`BoardSummary` from `frontend/src/lib/editors/whiteboard/operations.ts`."""
    picture: str | None = Field(default=None, max_length=64)
    """The sha256 of a PNG of the board, taken and stored as one of the
    workspace's loose blobs as they asked. Null for an empty board. The
    model is shown it with the question when the board holds handwriting,
    and otherwise only when it asks for it."""


class DocumentShown(BaseModel):
    """A structured document the person had on screen when they asked -- a
    flashcard deck, a beat, a notebook, a JSON file: the file's own JSON
    text, what it says in words, and a picture of the editor the person is
    looking at, all as they were then.

    THE SAME DOCUMENT, TWO WAYS. A person works in an editor made for the
    format; the tutor works on the text underneath, which models read and
    write well, and looks at the picture to see what the person sees.

    SENT WHOLE ONLY WHEN SMALL. The question tells the tutor what the
    document is and how big, and carries a small one in words and as its
    text; the tutor reads the rest, and sees the picture, with
    `read_document` (`screen.py`), which answers from this.

    PRESENT ONLY WHEN SUCH A DOCUMENT IS OPEN (and no board is), and its
    presence is what brings the document kit. See `document.py`.
    """

    entry: UUID | None = None
    path: str = Field(default="", max_length=1_000)
    format: str = Field(default="json", max_length=40)
    """`cards`, `beat`, `notebook` or `json`."""
    text: str = Field(default="", max_length=400_000)
    """The file's JSON text as it is on screen, unsaved typing included."""
    description: str = Field(default="", max_length=100_000)
    """The document in words, as its editor shows it."""
    picture: str | None = Field(default=None, max_length=64)
    """The sha256 of a PNG of the editor, taken and stored as one of the
    workspace's loose blobs as they asked. Null when none could be taken.
    The model is shown it only when it asks for it."""


class ToolAnswer(BaseModel):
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


class Asking(BaseModel):
    """A question, and everything needed to answer it in context."""

    message: UUID
    """Minted by the client, so asking twice is answered rather than asked
    twice -- the same reason every other id here is."""

    text: str = Field(min_length=1, max_length=32_000)

    snapshot: UUID | None = None
    """The workspace as it stood when this was asked.

    Nullable because a snapshot is a transaction like any other and can be
    refused, or never sent at all. See `ChatAskedRow.snapshot`.
    """

    attached: list[Attaching] = Field(default_factory=list, max_length=50)
    """The files on screen: every panel showing one, side by side. Not a
    board or a document, which go as `board` and `document`."""

    front: str | None = Field(default=None, max_length=1_000)
    """The path of the file in front: the panel the person last worked in.
    One of those on screen, a board's or a document's included. A label, as
    `Attaching.path` is: the tutor is told which one it is."""

    open_behind: list[Annotated[str, Field(max_length=1_000)]] = Field(default_factory=list, max_length=100)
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
    again, exactly as it sends the files again -- see `screen.where` for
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
    what said the answer. `ChatAnsweredRow.model` is where it lands, which is
    what makes two answers to the same question tellable apart afterwards.
    """

    board: BoardShown | None = None
    """The whiteboard on screen, if any. See `BoardShown`."""

    document: DocumentShown | None = None
    """The structured document on screen, if any and no board is. See
    `DocumentShown`."""

    thinking: str | None = None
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


class Asked(BaseModel):
    """Where to listen for the answer.

    The message id comes back too, though the client minted it: a client that
    asked twice is told which question this is the answer to, rather than
    having to assume.
    """

    message: UUID
    token: str


class Attached(BaseModel):
    entry: UUID
    executions: list[Executed] = Field(default_factory=list)


Choice = Literal["applied", "dismissed"]
"""What a person did with a change the tutor offered them as a card."""


class Turn(BaseModel):
    """One exchange, as the panel reads it back."""

    message: UUID
    at: Occurrence
    text: str
    snapshot: UUID | None = None
    attached: list[Attached] = Field(default_factory=list)
    answer: str | None = None
    """What the tutor said, or null if it never finished saying it."""
    failure: str | None = None
    model: str | None = None
    thinking: str | None = None
    """How hard that model was asked to think, or null if nobody said -- see
    `ChatAnsweredRow.thinking` for why those nulls are not all one thing."""
    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools. See `ChatAnsweredRow.parts`."""
    choices: dict[str, Choice] = Field(default_factory=dict)
    """What the person did with each change the answer offered, by the
    tool call's `id` among `parts`: applied or dismissed. A change they have
    done neither with is not here. See `ChatChoice`."""


class Choosing(BaseModel):
    """The person pressed Apply (and it worked) or Dismiss on a card the
    tutor offered. See `ChatChoice`."""

    message: UUID
    """The question whose answer offered the change."""
    call: str = Field(min_length=1, max_length=200)
    """The tool call the card is for: its `id` among the answer's parts."""
    choice: Choice


class Transcript(BaseModel):
    turns: list[Turn]
    """Newest first, like every other paged read here."""

    more: bool
    """Whether there is anything older. See `History.more`."""


class Answering(BaseModel):
    """One line of the answer stream.

    TWO KINDS, and the second is not a courtesy. A delta is a piece; `ended`
    carries the whole text and whatever went wrong, so a client that joined
    late, missed a frame, or wants to check what it assembled has the answer
    itself rather than only the pieces of it.
    """

    type: Literal["delta", "ended", "tool", "tool_result"]
    delta: str = ""
    text: str = ""
    failure: str | None = None
    tool: dict[str, Any] | None = None
    """For `tool`: a call the tutor made -- `{id, name, input, client}`, and
    when `client` is true the browser is to do it and post a `ToolAnswer`.
    For `tool_result`: `{id, ok, text, images, data}`."""


