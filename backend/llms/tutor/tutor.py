"""The tutor: what it is asked, what it is shown, and what it says back.

NOTHING HERE IMPORTS A MODEL LIBRARY. What a tutor is, to this package, is one
method: given what has been said, produce more text. `ITutor` is that method,
the host supplies it (`backend/tutoring.py`), and `llm.py` is the one that
actually talks to anybody.

That seam is not ceremony. It is what lets the whole feature be driven in a
test, on a machine with no API key, against a tutor that says what the test
told it to.

WHAT A GENERATION IS. Answering is slower than a request should be, so asking
and reading the answer are two calls: the first records the question and starts
the work, the second attaches to it. In between, the work belongs to nobody --
which is the point. A person who asks and closes the tab has still asked, and
the answer is written down whether or not anyone was listening. Losing the
connection loses the live text and nothing else; the transcript has it.
"""

from __future__ import annotations

import asyncio
import inspect
import io
import secrets
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any, AsyncIterator, Awaitable, Callable, Iterable, Iterator, Literal, Mapping, Protocol, Sequence, cast
from uuid import UUID

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, desc, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.sqlmodel_utils.associations import get_id, now

from wsfs import reconstruct
from wsfs.blobs import Blobs
from wsfs.contract import Executed, Occurrence, Versions
from wsfs.minted import minted_at
from wsfs.models import Execution, Snapshotted
from wsfs.text import Text

from .contract import Asking, Attached, Choice, Choosing, Transcript, Turn
from .models import ChatAnswered, ChatAsked, ChatAttachment, ChatChoice

TOKEN_TTL = timedelta(minutes=10)
"""How long a token to listen may go unclaimed. Generous: a slow page load
should not cost somebody the answer they are already paying for."""

KEPT_AFTER_FINISHING = timedelta(minutes=5)
"""How long a finished generation stays attachable.

Long enough for a client that asked and was slow to attach; short enough that
a process answering all day does not hold every answer it ever gave. What is
dropped is only the live copy -- the answer itself is a row.
"""

Role = Literal["system", "user", "assistant", "tool"]

Thinking = Literal["default", "off", "low", "medium", "high"]
"""How hard the model should think before it answers.

`default` IS NOT A CHOICE, and no panel draws it: it is what a question that
names no level gets on a model whose own default is left to its provider --
nothing is said about thinking at all, and the model does whatever it does
when nobody asks. It is a word rather than a null so that an answer given that
way is written down as exactly that, distinct from `off`, which is a request
not to think. See `Offer.default` in `llm.py`.

ONE VOCABULARY FOR ALL OF THEM, and it is deliberately not any provider's. No
two of the models this can be pointed at agree on what the levels are called or
how many there are -- see `llm.py`, which is where each of these becomes an
argument somebody's API recognizes. Here it is four words, ordered least to
most, because that is what a person is choosing between: how long they are
willing to wait.

WHICH OF THE FOUR A MODEL ACTUALLY HAS IS A QUESTION FOR THE TUTOR. Gemini
cannot be told not to think, so it has no `off`; nothing in this package knows
that, and `ITutor.thinking` is how a panel finds out what to draw.
"""


@dataclass(frozen=True)
class Image:
    """A picture the student is looking at, handed over with the question."""

    name: str
    mime: str
    data: bytes


@dataclass(frozen=True)
class Said:
    """One line of the conversation as a model will be given it.

    This package's own type rather than any library's, so that nothing about
    which model is in use reaches the rest of the code. Images come before
    the text in what the model is given, each introduced by its name.
    """

    role: Role
    text: str
    images: tuple[Image, ...] = ()
    calls: tuple[Called, ...] = ()
    """For an assistant line, the tools it called, in order. Each is answered
    by one of the `tool` lines straight after it."""
    answers: str | None = None
    """For a `tool` line, the id of the call it is the result of."""
    failed: bool = False
    """For a `tool` line, whether the call failed."""


@dataclass(frozen=True)
class Called:
    """A call an earlier answer made, as `_replayed` gives it back. Not the
    providers' own `ToolCall`, for the reason `Said` is not their message."""

    id: str
    name: str
    input: dict[str, Any]


@dataclass(frozen=True)
class Usage:
    """What one answer cost in tokens, as the provider counted it.

    This package's own type, like `Said`. Any field may be `None`: providers
    report different subsets, and a blank is the record that one did not say.
    """

    input_tokens: int | None
    output_tokens: int | None
    cache_read_tokens: int | None
    cache_write_tokens: int | None


class ITutor(Protocol):
    """Whatever actually answers. See `llm.py` for the one that does."""

    @property
    def model(self) -> str:
        """Which model answers when a question does not name one.

        Still the thing the transcript records for those questions -- see
        `Tutoring._write`, which writes down whichever of the two was used.
        """
        ...

    def thinking(self, model: str | None = None) -> Sequence[Thinking]:
        """Which levels that model offers, least first.

        EMPTY MEANS IT HAS NO SAY -- a model with nothing to choose between --
        and a panel handed an empty list draws no control rather than a dead
        one.
        """
        ...

    def level(self, model: str | None = None) -> "Thinking | None":
        """What that model thinks at when a question names no level."""
        ...

    def nearest(self, model: str | None, level: Thinking) -> Thinking:
        """The closest level that model has to the one asked for.

        For a level arriving from a configuration rather than from somebody's
        click -- see `Offer.nearest` in `llm.py` for why that is clamped
        rather than refused.
        """
        ...

    @property
    def offered(self) -> Sequence[str]:
        """Every model a question is allowed to name, `model` among them.

        A LIST RATHER THAN A GUESS, because the alternative is finding out at
        the far end of a stream. A name that is not here is refused by the
        route before a generation starts, so a client that typoed one is told
        so instead of watching an empty panel and then reading a provider's
        error in it.

        STILL NOTHING ABOUT WHICH MODELS THOSE ARE. This package holds the
        strings a caller may send and compares them; what they mean is
        `llm.py`'s business, exactly as it was when there was one.
        """
        ...

    def answer(
        self,
        conversation: Sequence[Said],
        model: str | None = None,
        thinking: Thinking | None = None,
    ) -> AsyncIterator[str | Usage]:
        """Deltas, in order, until there are no more -- and, if the provider
        counts, one `Usage` among them, ordinarily last.

        `model` is one of `offered`, and `thinking` one of that model's
        `thinking` -- or nothing at all for either, which is the default and
        that model's own default level. Both are per-call rather than
        per-tutor because two people in the same workspace may be asking two
        different things of two different models, and one process answers
        both.
        """
        ...


SYSTEM = """\
You are the tutor in a learning workspace. The person you are helping is \
learning, in a course. Each question names what is on their screen: the files, \
and what their editor shows of each, and a whiteboard or a document when one \
is open.

Help with whatever they have open, whatever the course is otherwise about, \
unless the course's instructions say otherwise. Do not remark on the subject \
being different from the course.

If a run on their screen raised, read its output before answering -- the \
error is usually in it.

If you have been shown an image, it is something they are looking at -- a \
screenshot, a photo of a worksheet, a plot their code drew. Read it as \
carefully as the files.

If you cannot see enough to answer, say what you would need to see.

How to teach -- how much to give away, how long to answer, the subject and \
its words -- is the course's to say, and comes after what your tools are \
for.\
"""
"""What every tutor is, said first with every question. It says nothing of
how to teach: that is the course's and the activity's (`briefing.py`)."""


# -- what a question is shown ---------------------------------------------------------


def _fenced(name: str, body: str) -> str:
    """A file, marked so a model can tell where it starts and stops.

    Backticks counted rather than assumed: a markdown file containing a fence
    would otherwise close ours, and everything after it would read as prose.
    """
    longest = 0
    run = 0
    for character in body:
        run = run + 1 if character == "`" else 0
        longest = max(longest, run)
    fence = "`" * max(3, longest + 1)
    return f"{name}\n{fence}\n{body}\n{fence}"


MOST_CHARACTERS = 12_000
"""How much of one long text `_abridged` keeps by default -- roughly 3,000
tokens. A ceiling on the pathological case (the output of a loop that printed
for a minute) rather than a budget the ordinary case lives within."""


def _abridged(text: str, name: str, most: int = MOST_CHARACTERS) -> str:
    """`text`, with the middle removed if it is too long to send.

    THE MIDDLE, KEEPING BOTH ENDS. A file's top says what it imports and what
    it defines; its bottom is usually what the student just typed. Truncating
    at the end would throw away the half most likely to hold the bug, so what
    goes is the part in between.

    AND IT SAYS WHAT IT DROPPED, by line number. A model that has been told
    exactly which lines are missing can ask for those lines; one handed a
    silently shortened file cannot tell the difference between code that is
    absent and code that was never written, and will confidently explain the
    wrong program. The marker is the whole point of this function -- the saving
    is incidental.
    """
    if len(text) <= most:
        return text

    lines = text.splitlines()
    half = most // 2

    def kept(over: Iterable[str]) -> list[str]:
        length, kept_lines = 0, []
        for line in over:
            length += len(line) + 1
            if length > half:
                break
            kept_lines.append(line)
        return kept_lines

    head = kept(lines)
    tail = kept(reversed(lines))
    tail.reverse()

    if not head and not tail:
        """ONE LINE, LONGER THAN THE WHOLE BUDGET -- a minified file, or a
        program that printed without newlines. There is no middle to cut, so
        the cut is made mid-line and said so."""
        return (
            text[:most]
            + f"\n{_ELIDED} the rest of {name} ({len(text) - most:,} more"
            " characters, no line breaks to cut on). Ask the student to show"
            " the part you need."
        )

    first, last = len(head) + 1, len(lines) - len(tail)
    elided_characters = len("\n".join(lines[len(head) : last]))
    return "\n".join(
        [
            *head,
            f"{_ELIDED} lines {first:,}-{last:,} of {len(lines):,} in {name}"
            f" ({elided_characters:,} characters). If you need this part, ask the student to"
            " show it -- name the file and the line numbers.",
            *tail,
        ]
    )


_ELIDED = "... [PYTUTOR ABRIDGED]"
"""Deliberately unlike anything a student writes, and it names this program so
that a model meeting it cannot read it as a comment somebody left in the
code."""


def _outputs(outputs: Iterable[Any]) -> str:
    """Whatever the kernel produced, as text.

    Opaque to this server -- see `Execution.outputs` -- so it is rendered
    rather than interpreted: a dict with a `text` in it is almost always the
    interesting part, and anything else is shown as it stands.
    """
    lines: list[str] = []
    for output in outputs:
        if isinstance(output, str):
            lines.append(output)
        elif isinstance(output, dict):
            text = output.get("text") or output.get("data") or output
            lines.append(text if isinstance(text, str) else repr(text))
        else:
            lines.append(repr(output))
    return "\n".join(lines).strip()


IMAGE_MIMES = ("image/jpeg", "image/png", "image/gif", "image/webp")
"""What every provider in `llm.py` accepts as an image."""

MOST_IMAGE_BYTES = 4 * 1024 * 1024
"""The largest image sent as it stands; a bigger one is shrunk first. Under
the 5 MB the strictest provider refuses, with room for base64."""

LONGEST_EDGE = 1568
"""Pixels. Providers downscale to about this anyway, so a picture shrunk to
it loses nothing the model would have seen, costs fewer tokens, and can never
hit the edge limit a provider refuses outright."""


def fitted(name: str, mime: str, data: bytes) -> Image | None:
    """`data` as an image a provider will take, or nothing if it cannot be made one.

    Decodes and re-encodes, so call it off the event loop.
    """
    if mime not in IMAGE_MIMES:
        return None
    try:
        from PIL import Image as Pillow

        with Pillow.open(io.BytesIO(data)) as source:
            if len(data) <= MOST_IMAGE_BYTES and max(source.size) <= LONGEST_EDGE:
                return Image(name=name, mime=mime, data=data)
            picture = source.convert("RGBA")
        picture.thumbnail((LONGEST_EDGE, LONGEST_EDGE))
        flat = Pillow.new("RGB", picture.size, "white")
        flat.paste(picture, mask=picture.getchannel("A"))
        for quality in (85, 70, 50):
            out = io.BytesIO()
            flat.save(out, format="JPEG", quality=quality, optimize=True)
            if out.tell() <= MOST_IMAGE_BYTES:
                return Image(name=name, mime="image/jpeg", data=out.getvalue())
    except Exception:  # noqa: BLE001 -- a picture that cannot be read is just not shown
        return None
    return None


async def _shown(
    session: AsyncSession,
    text: Text,
    blobs: Blobs,
    workspace_id: UUID,
    request: Asking,
    starter_metadata: Mapping[str, str] | None = None,
) -> tuple[str, list[Image]]:
    """What was on the person's screen when they asked, for the current
    question only: each file named, with its size and what its editor showed
    of it, and each run its terminal showed, in a line. The images among
    them go along as images. A starter file whose settings show a markdown
    file above it (`starter_metadata`: its path in the work, to that file's
    path) says that file's path, for the tutor to read.

    NAMED, NOT WRITTEN OUT. The tutor reads what it needs with its tools,
    which read the files as they were when the question was asked: a file
    of four hundred lines costs the lines it reads, not four hundred, and a
    question about one function in it costs that function.

    ONLY THE CURRENT ONE, deliberately. What a past turn contributes is what
    was said, and what its tools read.
    """
    if not request.attached:
        return "", []

    entry_ids = [one.entry for one in request.attached]
    versions = await _versions_in(session, workspace_id, request, entry_ids)
    reconstructions = {
        entry.id: entry
        for entry in await reconstruct.reconstructed(session, text, workspace_id, versions)
    }
    runs = await _runs(session, workspace_id, request)

    lines: list[str] = []
    images: list[Image] = []
    for one in request.attached:
        entry = reconstructions.get(one.entry)
        name = one.path or (entry.name if entry else None) or str(one.entry)
        body = entry.content if entry else None
        view_note = f" -- {one.seen.strip()}" if one.seen and one.seen.strip() else ""
        metadata = (starter_metadata or {}).get(one.path or "")
        if metadata is not None:
            view_note = f" (its metadata, shown above it: {metadata}){view_note}"
        if body is None:
            lines.append(f"- {name}{view_note}")
        elif body.type == "text":
            count = len(body.content.splitlines())
            lines.append(f"- {name}, {_count_of(count, 'line')}{view_note}")
        elif body.mime not in IMAGE_MIMES:
            lines.append(f"- {name} ({body.mime}, not text){view_note}")
        else:
            image = None
            try:
                data = await blobs.read(body.hash)
                image = await asyncio.to_thread(fitted, name, body.mime, data)
            except FileNotFoundError:
                pass
            if image is None:
                lines.append(f"- {name} ({body.mime}; it could not be shown to you){view_note}")
            else:
                images.append(image)
                lines.append(f"- {name}: attached above as Image {len(images)}{view_note}")

        terminal_runs = [runs[execution] for execution in one.executions if execution in runs]
        if terminal_runs:
            latest = max(terminal_runs, key=lambda run: run.timestamp)
            outcome = (
                f"raised: {_last_line(_outputs(latest.outputs))}"
                if not latest.ok
                else "ran without error"
            )
            lines.append(
                f"  its terminal shows {_count_of(len(terminal_runs), 'run')}; the latest {outcome}"
            )

    return (
        "On their screen when they asked (read_file reads these as they had them; "
        "read_run_output, what their runs printed):\n" + "\n".join(lines),
        images,
    )


def _count_of(count: int, thing: str) -> str:
    return f"{count} {thing}" if count == 1 else f"{count} {thing}s"


def _last_line(output: str) -> str:
    """The last line a run printed that says anything: a traceback's error."""
    for line in reversed(output.splitlines()):
        if line.strip():
            return line.strip()[:200]
    return "(it printed nothing)"


async def _versions_in(
    session: AsyncSession,
    workspace_id: UUID,
    request: Asking,
    entry_ids: Sequence[UUID],
) -> list[Versions]:
    """The tokens the snapshot recorded for the entries being asked about.

    A question with no snapshot has none, and is answered from its text alone.
    """
    if request.snapshot is None:
        return []
    rows = (
        await session.exec(
            select(Snapshotted).where(
                col(Snapshotted.snapshot) == request.snapshot,
                col(Snapshotted.workspace_id) == workspace_id,
                col(Snapshotted.entry_id).in_(entry_ids),
            )
        )
    ).all()
    return [
        Versions(
            id=row.entry_id,
            name_version=row.name_version,
            parent_version=row.parent_version,
            deleted_version=row.deleted_version,
            content_version=row.content_version,
        )
        for row in rows
    ]


async def _runs(
    session: AsyncSession, workspace_id: UUID, request: Asking
) -> dict[UUID, Any]:
    execution_ids = {one for attachment in request.attached for one in attachment.executions}
    if not execution_ids:
        return {}
    rows = (
        await session.exec(
            select(Execution).where(
                col(Execution.id).in_(execution_ids),
                col(Execution.workspace_id) == workspace_id,
            )
        )
    ).all()
    return {row.id: row for row in rows}


# -- what was asked before ------------------------------------------------------------


async def _before(
    session: AsyncSession,
    workspace_id: UUID,
    user_id: UUID,
    until: datetime,
) -> list[Turned]:
    """The conversation up to this question, oldest first.

    WHOSE conversation: this person's, in this workspace. Both, because a
    workspace can have more than one person in it and a tutor that answered
    somebody with a colleague's half-finished question would be reading out
    private work.

    NO FILES OR PICTURES. What a past turn contributes is what was said and
    what its tools did (`_replayed`), not what the question carried (`_shown`).
    """
    mine = (
        col(ChatAsked.workspace_id) == workspace_id,
        col(ChatAsked.user_id) == user_id,
        col(ChatAsked.timestamp) < until,
    )
    total = (
        await session.exec(select(func.count()).select_from(ChatAsked).where(*mine))
    ).one()
    rows = (
        await session.exec(
            select(ChatAsked)
            .where(*mine)
            .order_by(desc(col(ChatAsked.timestamp)))
            .limit(carried(total))
        )
    ).all()
    answers = await _answers(session, [row.id for row in rows])
    turns: list[Turned] = []
    for row in reversed(rows):
        answer = answers.get(row.id)
        turns.append(
            Turned(
                question=row.text,
                answer=answer.text if answer is not None else None,
                parts=answer.parts if answer is not None else None,
            )
        )
    return turns


@dataclass(frozen=True)
class Turned:
    """One earlier question and what was answered, as `_before` reads them."""

    question: str
    answer: str | None
    """Its words, or None if it never finished."""
    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools. See `ChatAnsweredRow.parts`."""


def _replayed(turns: Sequence[Turned], asking: Said) -> list[Said]:
    """The earlier turns and then `asking`, as the model is given them.

    AN ANSWER THAT USED TOOLS IS REPLAYED AS IT HAPPENED: its words, its
    calls, and what each call gave back (`_answered`). Its words alone would
    teach the model the wrong thing. A tutor shown its own "Done -- retries is
    now 5" with no call before it learns that saying so is how a change is
    made. One model did exactly that for every edit after its second, while
    the same question with no history behind it made the call every time.
    See `test_an_answer_that_used_tools_is_replayed_with_its_calls`.
    """
    messages: list[Said] = []
    call_numbers = iter(range(1, 1_000_000))
    for turn in turns:
        messages.append(Said(role="user", text=turn.question))
        if turn.answer:
            messages.extend(_answered(turn.answer, turn.parts, call_numbers))
    messages.append(asking)
    return messages


REPLAYED_RESULT = 1_500
"""How much of an earlier call's result is replayed, in characters.

Enough to say what the call did (`set tracks[1].steps[4]: done`), the start of
a file it read, or the error it hit. Not the whole of it, because results are
big and stale: an edit's result ends with the whole document as it was then,
and every question after it would carry that again. The model can call the
tool again for the document as it is now."""


def _answered(answer: str, parts: list[dict[str, Any]] | None, call_numbers: Iterator[int]) -> list[Said]:
    """One earlier answer: an assistant line for each stretch of words with
    the calls that followed it, and a `tool` line for each call's result.

    THE IDS ARE NEW, numbered through the conversation, because the ones
    recorded are each provider's own and need not be unique across answers
    or acceptable to another (Gemini's `read_file:0` is not a valid Anthropic
    id). PICTURES ARE NOT REPLAYED; the result says there was one."""
    if not parts:
        return [Said(role="assistant", text=answer)]
    messages: list[Said] = []
    words = ""
    calls: list[Called] = []
    results: list[Said] = []
    for part in parts:
        if part.get("type") == "tool":
            call = Called(
                id=f"earlier_{next(call_numbers)}",
                name=str(part.get("name", "")),
                input=dict(part.get("input") or {}),
            )
            calls.append(call)
            results.append(_result(call.id, part.get("result") or {}))
            continue
        if calls:
            messages.append(Said(role="assistant", text=words, calls=tuple(calls)))
            messages.extend(results)
            words, calls, results = "", [], []
        words += str(part.get("text", ""))
    if words or calls:
        messages.append(Said(role="assistant", text=words, calls=tuple(calls)))
        messages.extend(results)
    return messages


def _result(call: str, result: dict[str, Any]) -> Said:
    ok = bool(result.get("ok", True))
    text = str(result.get("text") or ("done" if ok else "failed"))
    if len(text) > REPLAYED_RESULT:
        text = text[:REPLAYED_RESULT] + "…(cut: this is what it said then)"
    pictures = len(result.get("images") or [])
    if pictures:
        text += f"\n({pictures} picture{'s' if pictures > 1 else ''} with this, not kept)"
    return Said(role="tool", text=text, answers=call, failed=not ok)


TURNS_CARRIED = 20
"""How far back a question can see, at the least.

A limit rather than the whole transcript, because context is paid for by the
token and a conversation has no natural end. Twenty turns is a long tutoring
session and still a small prompt, since only the current turn carries files.
"""

TURNS_DROPPED_AT_ONCE = 10
"""How many of the oldest turns go at a time once there are too many.

IN A BLOCK RATHER THAN ONE PER QUESTION, for the provider's cache. What a
question carries is read back at a fraction of the price when it begins
exactly as the last one did; a window that slid by one would begin differently
every time and never be read back. So the start stays put for this many
questions, then jumps, and the conversation carried runs between
`TURNS_CARRIED` and the two added together.
"""


def carried(total: int) -> int:
    """How many of `total` earlier turns a question carries. See above."""
    if total <= TURNS_CARRIED:
        return total
    return total - (total - TURNS_CARRIED) // TURNS_DROPPED_AT_ONCE * TURNS_DROPPED_AT_ONCE


async def _answers(
    session: AsyncSession, messages: Sequence[UUID]
) -> dict[UUID, Any]:
    if not messages:
        return {}
    rows = (
        await session.exec(
            select(ChatAnswered).where(col(ChatAnswered.message_id).in_(messages))
        )
    ).all()
    return {row.message_id: row for row in rows}


async def prompt(
    session: AsyncSession,
    text: Text,
    blobs: Blobs,
    workspace_id: UUID,
    user_id: UUID,
    request: Asking,
    until: datetime,
    starter_metadata: Mapping[str, str] | None = None,
) -> list[Said]:
    """Everything the model is given, in the order it is given it.

    THE CALLER'S SYSTEM MESSAGE, IF IT SENT ONE, goes after this package's and
    before the conversation. After, because `SYSTEM` says what a tutor is and
    the caller's says what this particular one is teaching -- the narrower of
    two instructions is the one that should be read last. Before the turns,
    because instructions that arrive halfway through a conversation read as
    something somebody said in it.
    """
    screen_summary, images = await _shown(session, text, blobs, workspace_id, request, starter_metadata)
    context = (request.context or "").strip()
    asking = "\n\n".join(part for part in (request.text, screen_summary, context) if part)
    standing = (request.system or "").strip()
    return [
        Said(role="system", text=SYSTEM),
        *([Said(role="system", text=standing)] if standing else []),
        *_replayed(
            await _before(session, workspace_id, user_id, until),
            Said(role="user", text=asking, images=tuple(images)),
        ),
    ]


# -- writing it down ------------------------------------------------------------------


async def already_asked(
    session: AsyncSession, message: UUID
) -> bool:
    """Whether this question is already here.

    The same rule as everywhere else: a client whose connection dropped
    re-sends what it sent, and the second copy is answered rather than asked
    again -- which would cost a second generation and put two of the same
    question in the transcript.
    """
    existing = (
        await session.exec(
            select(ChatAsked.id).where(col(ChatAsked.id) == message).limit(1)
        )
    ).first()
    return existing is not None


def rows_for(
    workspace_id: UUID, user_id: UUID, request: Asking
) -> list[ChatAsked | ChatAttachment]:
    """The question and everything attached to it, as rows."""
    rows: list[ChatAsked | ChatAttachment] = [
        ChatAsked(
            id=request.message,
            workspace_id=workspace_id,
            user_id=user_id,
            snapshot=request.snapshot,
            text=request.text,
            utc_offset=request.offset,
        )
    ]
    for attachment in request.attached:
        if not attachment.executions:
            rows.append(
                ChatAttachment(
                    message_id=request.message,
                    entry_id=attachment.entry,
                    execution_id=None,
                )
            )
            continue
        rows.extend(
            ChatAttachment(
                message_id=request.message,
                entry_id=attachment.entry,
                execution_id=execution,
            )
            for execution in attachment.executions
        )
    return rows


# -- reading the transcript back ------------------------------------------------------


async def transcript(
    session: AsyncSession,
    workspace_id: UUID,
    user_id: UUID,
    before: datetime | None,
    limit: int,
) -> Transcript:
    """This person's conversation here, newest first.

    Paged the same way the file history is, and for the same reason: a panel
    shows the last few and asks for more when somebody scrolls past them. The
    cursor is a time rather than an offset, so a question arriving while
    somebody is reading does not shift the page under them.
    """
    conditions = [
        col(ChatAsked.workspace_id) == workspace_id,
        col(ChatAsked.user_id) == user_id,
    ]
    if before is not None:
        conditions.append(col(ChatAsked.timestamp) < before)

    rows = (
        await session.exec(
            select(ChatAsked)
            .where(*conditions)
            .order_by(desc(col(ChatAsked.timestamp)), desc(col(ChatAsked.id)))
            .limit(limit + 1)
        )
    ).all()
    more = len(rows) > limit
    rows = list(rows[:limit])

    answers = await _answers(session, [row.id for row in rows])
    attachments = await _attached(session, [row.id for row in rows])
    choices = await _choices(session, [row.id for row in rows])

    return Transcript(
        turns=[
            Turn(
                message=row.id,
                at=Occurrence(
                    minted=minted_at(row.id),
                    offset=row.utc_offset,
                    accepted=row.timestamp,
                ),
                text=row.text,
                snapshot=row.snapshot,
                attached=attachments.get(row.id, []),
                answer=None if row.id not in answers else answers[row.id].text,
                failure=None if row.id not in answers else answers[row.id].failure,
                model=None if row.id not in answers else answers[row.id].model,
                thinking=(
                    None if row.id not in answers else answers[row.id].thinking
                ),
                parts=None if row.id not in answers else answers[row.id].parts,
                choices=choices.get(row.id, {}),
            )
            for row in rows
        ],
        more=more,
    )


async def _choices(session: AsyncSession, messages: Sequence[UUID]) -> dict[UUID, dict[str, Choice]]:
    """What the person did with each change these questions' answers
    offered, by question and then by tool call. See `ChatChoice`."""
    if not messages:
        return {}
    rows = (
        await session.exec(select(ChatChoice).where(col(ChatChoice.message_id).in_(messages)))
    ).all()
    by_message: dict[UUID, dict[str, Choice]] = {}
    for row in rows:
        by_message.setdefault(row.message_id, {})[row.call] = cast(Choice, row.choice)
    return by_message


async def chose(session: AsyncSession, workspace_id: UUID, user_id: UUID, choosing: Choosing) -> bool:
    """Keep what the person did with a change the tutor offered them; False,
    keeping nothing, when the question is not theirs in this workspace.

    WHETHER OR NOT THE ANSWER IS WRITTEN YET: a card can be pressed while the
    answer it is in is still being given (`ChatChoice`).

    APPLIED STAYS APPLIED. Applying changed a file, and a dismissal after it
    -- from another tab, still showing the card -- does not change that back.
    Anything else replaces nothing: the first word on a card is its word, and
    saying it again (a resent request) is answered the same way.
    """
    asker = (
        await session.exec(
            select(ChatAsked.user_id).where(
                col(ChatAsked.id) == choosing.message,
                col(ChatAsked.workspace_id) == workspace_id,
            )
        )
    ).first()
    if asker != user_id:
        return False
    statement = insert(ChatChoice).values(
        id=get_id(),
        timestamp=now(),
        message_id=choosing.message,
        call=choosing.call,
        choice=choosing.choice,
    )
    await session.exec(
        statement.on_conflict_do_update(
            index_elements=["message_id", "call"],
            set_={"choice": statement.excluded.choice, "timestamp": statement.excluded.timestamp},
            where=(statement.excluded.choice == "applied") & (col(ChatChoice.choice) != "applied"),
        )
    )
    await session.commit()
    return True


async def _attached(
    session: AsyncSession, messages: Sequence[UUID]
) -> dict[UUID, list[Attached]]:
    """What went with each of these questions, folded back into files.

    Stored one row per file-and-run precisely so this can be asked by index;
    read back, the rows for one file become one `Attached` with its runs in
    it, which is the shape the panel drew them in.
    """
    if not messages:
        return {}
    rows = (
        await session.exec(
            select(ChatAttachment).where(col(ChatAttachment.message_id).in_(messages))
        )
    ).all()
    runs = await _executions(
        session,
        [row.execution_id for row in rows if row.execution_id is not None],
    )

    by_message: dict[UUID, dict[UUID, Attached]] = {}
    for row in rows:
        files = by_message.setdefault(row.message_id, {})
        attachment = files.setdefault(row.entry_id, Attached(entry=row.entry_id))
        run = runs.get(row.execution_id) if row.execution_id is not None else None
        if run is not None:
            attachment.executions.append(run)
    return {
        message: list(files.values()) for message, files in by_message.items()
    }


async def _executions(
    session: AsyncSession, execution_ids: Sequence[UUID]
) -> dict[UUID, Executed]:
    if not execution_ids:
        return {}
    rows = (
        await session.exec(
            select(Execution).where(col(Execution.id).in_(set(execution_ids)))
        )
    ).all()
    return {
        row.id: Executed(
            transaction=row.id,
            snapshot=row.snapshot,
            entry=row.entry_id,
            at=Occurrence(
                minted=minted_at(row.id),
                offset=row.utc_offset,
                accepted=row.timestamp,
            ),
            outputs=row.outputs,
            ok=row.ok,
        )
        for row in rows
    }


# -- the answer being written ---------------------------------------------------------


@dataclass(frozen=True)
class Finished:
    """One completed generation, as the thing that records it needs it.

    ONE OBJECT RATHER THAN SIX ARGUMENTS. What is written down about an answer
    has grown twice now -- the model, then the level, then what it cost -- and
    each time it grew through a callback signature that every host implements.
    A record of what happened is a thing; passing it as one means the next
    measurement is a field here rather than a break for everybody.
    """

    text: str
    """What was produced, including a partial when something went wrong."""

    failure: str | None
    """Null when it finished. Otherwise why it did not."""

    model: str
    """Which model said it -- resolved, never the caller's `None`."""

    thinking: "Thinking | None"
    """How hard it was asked to think, or null if that model has no say."""

    first_ms: int | None
    """Milliseconds until the first character. Null if there never was one."""

    total_ms: int
    """Milliseconds until the answer ended, however it ended."""

    usage: Usage | None
    """What it cost in tokens, if the provider said."""

    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools; null when it was only text.
    See `ChatAnswered.parts`."""


@dataclass(frozen=True)
class Exchange:
    """One finished question and its answer, for a host that wants telling.

    WHY A HOST WOULD WANT TELLING. Everything this package does with an answer
    is write it down; a host may also want to DO something with it -- put it in
    front of staff, count it, alert on it -- and none of that belongs in here.
    This is what such a listener would be handed; nothing here hands it on yet.

    EVERYTHING IN ONE OBJECT, including the question. A listener that had to go
    back to the database to find out what was asked would be re-reading a row
    this process wrote a moment ago, and would have to be given a session to do
    it -- which is how a notification hook turns into a second copy of the
    transcript reader.
    """

    workspace: UUID
    user: UUID
    message: UUID
    """The question's id, which is also the answer's -- one answer per
    question. Enough to find the rows if a listener wants more than this."""

    asked: str
    """What the person typed. NOT what the model was shown: the files, the run
    output and the system prompt are all absent, because a listener wants the
    conversation rather than the prompt."""

    answer: Finished
    """What came back, and what it cost. See `Finished`."""


@dataclass
class Generation:
    """One answer as it is produced, and everything a listener needs.

    ACCUMULATED RATHER THAN QUEUED. A queue is consumed, so an answer that
    finished before anybody attached would be delivered to nobody -- and
    attaching late is the ordinary case, since the request that starts this
    returns before the client has opened anything. Keeping the deltas means a
    listener replays from the beginning however late it is, and a second
    listener is free (`test_a_listener_who_attaches_after_the_end_still_hears_all_of_it`).
    """

    pieces: list[str | dict[str, Any]] = field(default_factory=list)
    """Text deltas, and -- for an answer using tools -- tool events between
    them (dicts: `{type: "tool" | "tool_result", ...}`)."""
    done: bool = False
    """The answer has ended, however it ended."""
    failure: str | None = None
    """Why it ended early, or None."""
    progress: asyncio.Condition = field(default_factory=asyncio.Condition)
    """Notified whenever `pieces` grows or the answer ends."""
    finished_at: datetime | None = None
    """When it ended, on the wall clock. Read by `Tutoring._forget_the_stale`."""

    async def add(self, delta: str) -> None:
        """Say some more text, and wake every listener."""
        async with self.progress:
            self.pieces.append(delta)
            self.progress.notify_all()

    waiting: dict[str, asyncio.Future[dict[str, Any]]] = field(default_factory=dict)
    """Tool calls the browser has been asked to carry out, by call id."""

    async def event(self, event: dict[str, Any]) -> None:
        """Say a tool event (`{type: "tool" | "tool_result", ...}`), and wake
        every listener."""
        async with self.progress:
            self.pieces.append(event)
            self.progress.notify_all()

    def expect(self, call: str) -> asyncio.Future[dict[str, Any]]:
        """Wait for the browser's result for `call`; `answered` sets it."""
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self.waiting[call] = future
        return future

    def answered(self, call: str, result: dict[str, Any]) -> bool:
        """The browser's result for a call. False if nothing is waiting."""
        future = self.waiting.pop(call, None)
        if future is None or future.done():
            return False
        future.set_result(result)
        return True

    async def end(self, failure: str | None, when: datetime) -> None:
        """The answer is over: every listener's `follow` finishes."""
        async with self.progress:
            self.failure = failure
            self.done = True
            self.finished_at = when
            self.progress.notify_all()

    async def follow(self) -> AsyncIterator[str | dict[str, Any]]:
        """Every delta from the first, then every one as it arrives."""
        at = 0
        while True:
            async with self.progress:
                await self.progress.wait_for(
                    lambda: len(self.pieces) > at or self.done
                )
                deltas = self.pieces[at:]
                at = len(self.pieces)
                is_over = self.done
            for delta in deltas:
                yield delta
            if is_over:
                return

    @property
    def text(self) -> str:
        """Everything said so far, without the tool events."""
        return "".join(piece for piece in self.pieces if isinstance(piece, str))


class Tutoring:
    """Every answer being written in this process, by the token that names it.

    IN MEMORY, AND THAT IS THE POINT. A token here is not a durable fact like
    the stream's -- it names a generation running in THIS process, and one
    claimed anywhere else would name work that host is not doing. What is
    durable is the answer, which is a row, written when the generation ends
    whether or not anybody was listening.
    """

    def __init__(
        self,
        tutor: ITutor,
        now: Any,
        elapsed: Callable[[], float] = time.monotonic,
    ) -> None:
        self._tutor = tutor
        self._now = now
        self._elapsed = elapsed
        """A MONOTONIC CLOCK, and separate from `now` on purpose. `now` says
        when a thing happened and has to be a wall clock to be comparable with
        every other timestamp here; a DURATION measured on a wall clock is
        wrong whenever one is adjusted underneath it, which is rare, silent,
        and exactly the kind of outlier that would survive into a study. Taken
        as an argument for the same reason `now` is: so a test can say how long
        something took instead of waiting for it to take that long."""
        self._live: dict[str, Generation] = {}
        self._running: set[asyncio.Task[None]] = set()

    @property
    def model(self) -> str:
        """The model a question that names none gets. See `ITutor.model`."""
        return self._tutor.model

    @property
    def offered(self) -> Sequence[str]:
        """What a question may name. See `ITutor.offered`."""
        return self._tutor.offered

    def thinking(self, model: str | None = None) -> Sequence[Thinking]:
        """Which levels a model offers. See `ITutor.thinking`."""
        return self._tutor.thinking(model)

    def level(self, model: str | None = None) -> Thinking | None:
        """A model's own default level. See `ITutor.level`."""
        return self._tutor.level(model)

    @property
    def tutor(self) -> ITutor:
        """The tutor itself, for the one caller that is not a conversation."""
        return self._tutor

    def start(
        self,
        conversation: Sequence[Said],
        record: Any,
        model: str | None = None,
        thinking: Thinking | None = None,
    ) -> str:
        """Begin answering, and answer with the token to listen on.

        `record` is handed a `Finished` and is what writes it down. It is
        passed in rather than done here so this class owns the generation and
        nothing else -- it has no session, and should not have one.

        `model` and `thinking` are what this question asked for, if it asked.
        Nothing here checks either against what is offered: the route does,
        before this is reached, because a refusal is an answer to a REQUEST and
        by the time there is a generation there is nobody left to refuse.
        """
        return self._launch(
            lambda generation: self._write(generation, conversation, record, model, thinking)
        )

    def start_with_tools(
        self,
        conversation: Sequence[Said],
        record: Any,
        model: str | None,
        thinking: Thinking | None,
        tools: Sequence[Any],
        server: Mapping[str, ServerTool],
        pictures: Callable[[Sequence[str]], Awaitable[list[dict[str, Any]]]],
        preparers: Mapping[str, Preparer] | None = None,
    ) -> str:
        """`start`, for a tutor that may use tools. See `briefing.py` and
        `kit.py`.

        `server` does the tools that need nothing from the browser; every
        other call goes to the browser in the answer stream and waits for its
        result. `pictures` turns the sha256s a result names into image parts
        the model can see. `preparers` fill in a browser call's input with
        what only the server has, answer it without the browser, or finish
        its result: see `Preparer`.
        """
        return self._launch(
            lambda generation: self._converse(
                generation, conversation, record, model, thinking, tools, server, pictures, preparers or {}
            )
        )

    async def _converse(
        self,
        generation: Generation,
        conversation: Sequence[Said],
        record: Any,
        model: str | None,
        thinking: Thinking | None,
        tools: Sequence[Any],
        server: Mapping[str, ServerTool],
        pictures: Callable[[Sequence[str]], Awaitable[list[dict[str, Any]]]],
        preparers: Mapping[str, Preparer],
    ) -> None:
        tutor = cast(Any, self._tutor)
        offered = {tool.name for tool in tools}
        answering_model = model or tutor.model
        hard = thinking or tutor.level(model)
        failure: str | None = None
        start_time = self._elapsed()
        first: float | None = None
        usage: Usage | None = None
        parts: list[dict[str, Any]] = []
        messages: list[Any] = tutor.messages(conversation)
        try:
            for round_ in range(MOST_TOOL_ROUNDS + 1):
                calls: list[Any] = []
                turn: dict[str, Any] | None = None
                text = ""
                # The last round offers no tools, so the answer ends in words.
                round_tools = tools if round_ < MOST_TOOL_ROUNDS else ()
                async for piece in tutor.converse(messages, round_tools, model, thinking):
                    if isinstance(piece, Usage):
                        usage = piece if usage is None else _summed(usage, piece)
                    elif isinstance(piece, str):
                        if first is None and piece:
                            first = self._elapsed()
                        text += piece
                        await generation.add(piece)
                    elif isinstance(piece, dict):
                        turn = piece
                    else:
                        calls.append(piece)
                if text:
                    if parts and parts[-1]["type"] == "text":
                        parts[-1]["text"] += text
                    else:
                        parts.append({"type": "text", "text": text})
                if not calls:
                    break
                # The model's turn goes back as the provider gave it: its
                # calls, and whatever of its own it needs to go on from them
                # (see `Tool` in `llms/providers/base.py`).
                messages.append(turn or {"role": "assistant", "content": text})
                for call in calls:
                    # ONLY WHAT WAS OFFERED IS CARRIED OUT. A model can name a
                    # tool it was not given -- one the course's settings left
                    # out, say -- and that call must not reach the browser,
                    # which would carry it out.
                    is_offered = call.name in offered
                    on_server = is_offered and call.name in server
                    browser_input, result_without_browser, finish = call.input, None, None
                    if not is_offered:
                        result_without_browser = {
                            "ok": False,
                            "text": f"There is no tool named {call.name} here. Carry on with the tools you have.",
                        }
                    elif not on_server and call.name in preparers:
                        browser_input, result_without_browser, finish = await _prepared(preparers[call.name], call.input)
                    await generation.event(
                        {
                            "type": "tool",
                            "id": call.id,
                            "name": call.name,
                            "input": browser_input,
                            "client": not on_server and result_without_browser is None,
                        }
                    )
                    if on_server:
                        result = await _carried_out(server[call.name], call.input)
                    elif result_without_browser is not None:
                        result = result_without_browser
                    else:
                        try:
                            result = await asyncio.wait_for(
                                generation.expect(call.id), TOOL_WAIT_SECONDS
                            )
                            if finish is not None:
                                result = await _finished(finish, result)
                        except asyncio.TimeoutError:
                            generation.waiting.pop(call.id, None)
                            result = {
                                "ok": False,
                                "text": "The student's browser did not answer (the page may be "
                                "closed, or the board not open). Carry on without this.",
                            }
                    result = {
                        "ok": bool(result.get("ok", True)),
                        "text": str(result.get("text", ""))[:32_000],
                        "images": list(result.get("images") or [])[:8],
                        "data": result.get("data"),
                    }
                    await generation.event({"type": "tool_result", "id": call.id, **result})
                    parts.append(
                        {
                            "type": "tool",
                            "id": call.id,
                            "name": call.name,
                            "input": call.input,
                            "result": result,
                        }
                    )
                    content: list[dict[str, Any]] = [
                        {"type": "text", "text": result["text"] or ("done" if result["ok"] else "failed")}
                    ]
                    if result["images"]:
                        content.extend(await pictures(result["images"]))
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call.id,
                            "content": content,
                            **({} if result["ok"] else {"is_error": True}),
                        }
                    )
        except asyncio.CancelledError:
            failure = "the answer was interrupted"
            raise
        except Exception as reason:  # noqa: BLE001 -- reported, not swallowed
            failure = str(reason) or reason.__class__.__name__
        finally:
            for waiting in generation.waiting.values():
                waiting.cancel()
            end_time = self._elapsed()
            await generation.end(failure, self._now())
            try:
                await record(
                    Finished(
                        text=generation.text,
                        failure=failure,
                        model=answering_model,
                        thinking=hard,
                        first_ms=None if first is None else round((first - start_time) * 1000),
                        total_ms=round((end_time - start_time) * 1000),
                        usage=usage,
                        parts=parts if any(p["type"] == "tool" for p in parts) else None,
                    )
                )
            except Exception:  # noqa: BLE001 -- see `_write`
                pass

    def canned(self, text: str, record: Any) -> str:
        """Answer with fixed text, without asking the tutor.

        Used when the host refuses the question -- the student still gets a
        turn in their transcript, and it says why.
        """
        return self._launch(lambda generation: self._say(generation, text, record))

    def _launch(self, work: Callable[[Generation], Any]) -> str:
        self._forget_the_stale()
        token = secrets.token_hex(nbytes=16)
        generation = Generation()
        self._live[token] = generation
        task = asyncio.create_task(work(generation))
        self._running.add(task)
        task.add_done_callback(self._running.discard)
        return token

    async def _say(self, generation: Generation, text: str, record: Any) -> None:
        await generation.add(text)
        await generation.end(None, self._now())
        try:
            await record(
                Finished(
                    text=text,
                    failure=None,
                    model=self._tutor.model,
                    thinking=None,
                    first_ms=0,
                    total_ms=0,
                    usage=None,
                )
            )
        except Exception:  # noqa: BLE001
            pass

    def claim(self, token: str) -> Generation | None:
        """The generation a token names, or nothing if it names none.

        NOT single-use, unlike the stream's. A stream token buys a position in
        a sequence and spending it twice would replay it; this one names work
        that is happening anyway, and a page that reloaded mid-answer being
        able to pick it up again is a feature rather than a hole. It stops
        working when the answer is old, not when it is read
        (`test_a_token_names_its_answer_until_the_answer_is_old`).
        """
        return self._live.get(token)

    async def _write(
        self,
        generation: Generation,
        conversation: Sequence[Said],
        record: Any,
        model: str | None = None,
        thinking: Thinking | None = None,
    ) -> None:
        answering_model = model or self._tutor.model
        hard = thinking or self._tutor.level(model)
        """WHAT IS RECORDED IS WHAT WAS ASKED FOR, resolved here rather than
        read off the tutor afterwards -- the tutor's own `model` is the default
        and would name the wrong one on every question that chose. Written down
        even when the generation fails, because a failed turn whose model is
        blank is the one turn a comparison most wants to see.

        THE LEVEL IS RESOLVED THE SAME WAY, so a question that named none is
        recorded at the level it was actually answered at rather than as
        nothing. It is still nullable, for the model that has no levels to
        choose between and for every row written before any of this existed.
        See `test_a_failed_answer_is_recorded_with_the_model_and_level_it_was_asked_for`.
        """
        failure: str | None = None
        start_time = self._elapsed()
        first: float | None = None
        usage: Usage | None = None
        try:
            async for delta in self._tutor.answer(conversation, model, thinking):
                if isinstance(delta, Usage):
                    usage = delta
                    continue
                if first is None and delta:
                    # The first delta that says anything: providers open with
                    # empty frames. See `test_time_to_first_character_is_counted_from_the_first_that_says_something`.
                    first = self._elapsed()
                await generation.add(delta)
        except asyncio.CancelledError:
            failure = "the answer was interrupted"
            raise
        except Exception as reason:  # noqa: BLE001 -- reported, not swallowed
            failure = str(reason) or reason.__class__.__name__
        finally:
            end_time = self._elapsed()
            await generation.end(failure, self._now())
            try:
                await record(
                    Finished(
                        text=generation.text,
                        failure=failure,
                        model=answering_model,
                        thinking=hard,
                        first_ms=None if first is None else round((first - start_time) * 1000),
                        total_ms=round((end_time - start_time) * 1000),
                        usage=usage,
                    )
                )
            except Exception:  # noqa: BLE001
                """The answer is lost from the transcript and was still shown.

                Nothing better is available here: the person is reading it, and
                raising would only turn a database problem into an unhandled
                task exception nobody sees.
                """

    def _forget_the_stale(self) -> None:
        """Drop finished generations nobody is coming back for.

        Only the live copy: the answer is a row, and `KEPT_AFTER_FINISHING` is
        about how long a listener may be late, not about how long an answer
        lasts.
        """
        cutoff = self._now() - KEPT_AFTER_FINISHING
        for token, generation in list(self._live.items()):
            if generation.finished_at is not None and generation.finished_at < cutoff:
                del self._live[token]


MOST_TOOL_ROUNDS = 12
"""How many times one answer may stop to use tools before it must finish in
words -- a bound on cost, and on a tutor stuck redrawing the same graph.
See `test_the_last_round_offers_no_tools_so_the_answer_ends_in_words`.

TWELVE SINCE EVERY QUESTION CAN LOOK AROUND (`workspace.py`). Listing the
files, reading two of them, a search, a run's output, then pointing at lines
and offering a change is seven rounds before a word is said, and the six this
used to be cut a careful tutor off halfway through looking. Each round sends
the conversation again, so the bound is still worth having: twelve is
generous for looking and still stops a tutor reading the same file in a loop.
"""


ServerTool = Callable[[dict[str, Any]], "dict[str, Any] | Awaitable[dict[str, Any]]"]
"""A tool carried out on the server: given the call's input, its result
(`{ok, text, images, data}`), at once or awaited.

EITHER, so that `board.shown_graph` -- which has nothing to wait for --
stays a plain function, and a tool that reads the workspace can be a
coroutine bound to its question (`workspace.TutorView`)."""

Preparer = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
"""What the server adds to a browser tool's call before the browser gets it,
and to its result after.

Given the model's input, it answers `{"input": ...}`, what the browser is
sent instead -- the files a run needs, say, which the model never names and
the browser may not be able to read -- or `{"result": ...}`, the tool's
result without asking the browser at all (a run with nothing to run). Beside
`input` it may name a `finish`: given the browser's result, the result the
model is told (a run's writes kept on the server, say). The model's own input
is what is recorded either way: what is sent is the server's business, and
can be large."""

Finisher = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


async def _prepared(
    preparer: Preparer, tool_input: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any] | None, Finisher | None]:
    """What to send the browser, the result if there is no need to, and what
    finishes the browser's result: a preparation that raises answers the
    call as failed, as a server tool's does."""
    try:
        preparation = await preparer(tool_input)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return tool_input, {
            "ok": False,
            "text": f"That tool failed: {reason or reason.__class__.__name__}. Carry on without it.",
        }, None
    if "result" in preparation:
        return tool_input, preparation["result"], None
    return preparation.get("input", tool_input), None, preparation.get("finish")


async def _finished(finish: Finisher, result: dict[str, Any]) -> dict[str, Any]:
    """The browser's result as the model is told it; if finishing raises, the
    browser's own, said to have been only partly carried out."""
    try:
        return await finish(result)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return {
            **result,
            "text": f"{result.get('text', '')}\n(Its results could not all be kept: "
            f"{reason or reason.__class__.__name__}.)".strip(),
        }



async def _carried_out(tool: ServerTool, tool_input: dict[str, Any]) -> dict[str, Any]:
    """A server tool's result -- awaited if it has to be, and a failure the
    model is told about rather than the end of the answer if it raises."""
    try:
        result = tool(tool_input)
        if inspect.isawaitable(result):
            result = await result
        return cast(dict[str, Any], result)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return {
            "ok": False,
            "text": f"That tool failed: {reason or reason.__class__.__name__}. Carry on without it.",
        }

TOOL_WAIT_SECONDS = 120
"""How long to wait for the browser to carry out a tool (running Python
the first time loads the kernel, which can take most of a minute). After
that the model is told the browser did not answer, and carries on."""


def _summed(a: Usage, b: Usage) -> Usage:
    """Two rounds' usage as one answer's: every round is billed."""

    def add(x: int | None, y: int | None) -> int | None:
        return None if x is None and y is None else (x or 0) + (y or 0)

    return Usage(
        input_tokens=add(a.input_tokens, b.input_tokens),
        output_tokens=add(a.output_tokens, b.output_tokens),
        cache_read_tokens=add(a.cache_read_tokens, b.cache_read_tokens),
        cache_write_tokens=add(a.cache_write_tokens, b.cache_write_tokens),
    )


