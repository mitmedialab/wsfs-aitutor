"""What goes with a question before the tutor sees it: the prefill.

A READ THE TUTOR WOULD MAKE, MADE BEFORE IT ASKS. Every question carries a
slim picture of where the person is (`screen.describe_screen`), and the
tutor's read tools fetch the rest. A read costs a round, and a round sends
the whole prompt again, so the prefill guesses which reads the answer will
need and makes them first, the way a processor fetches what it expects to
be asked for. The tools stay: a guess that leaves something out costs the
round it would have cost anyway, so the answer is never worse for it.

TWO PARTS, AT ONCE, UNDER ONE DEADLINE (`screen.build_up_front_context`):

  THE RULE    Instant and fixed, and always applied. Small boards and
              documents go whole, and a board's picture when it holds
              handwriting (`screen.select_up_front`). And the text files on
              screen, the focused one first, while they fit in
              `MOST_TEXT_UP_FRONT`: nearly every question about code reads
              the file it is about.
  A DECIDER   Optional (`TUTOR_PREFILL_MODEL`; `llms/deciders.py`). Asked,
              of everything else the tutor could read here (`candidates`),
              whether the answer will need it: a board's or a document's
              picture, a file open in a tab behind, the assignment shown
              above a starter file, what a run printed, a file not open.
              One yes/no question for each, answered with a probability.

The rule's reads are carried out while the decider thinks. A decider that
has not answered by `Settings.deadline` (a second) is cancelled, and the
question goes with the rule's reads alone, as it would with no decider. So
is one that fails. Of what it answered, every read at or above
`Settings.threshold` goes too, most probable first, while it fits in
`MOST_PREFILLED` characters and `MOST_PICTURES` pictures.

WHAT A DECIDER IS SHOWN is what this question carried and the tutor could
read itself: the question, the last four lines of the conversation before
it, and the files on screen as the tutor is told of them
(`screen.describe_screen`, without the workspace's listing): each one's
path and length, what its editor shows (the lines in view, the cursor), how
its latest run ended (its error line), a board's items by kind, a
document's format and the first lines of its description. And what each
candidate is: its path, its kind and its size. Never a file's text. It may only pick from the candidates, and every read
goes through the tutor's own tools, which check who may read what.

KEPT FOR EVERY ANSWER (`Record`, as `ChatPrefill`): which decider, what
became of it, how long it took, every candidate's probability and what went,
and the screen it chose from (`screen_record`). That is how a threshold, a
deadline or a model is chosen afterwards (`evals/reading.py`).
"""

from __future__ import annotations

import asyncio
import mimetypes
from dataclasses import dataclass, field, replace
from typing import Any, Callable, Literal, Mapping, Sequence, cast, get_args

from llms.deciders import Decider, DecisionError, Judgment, Question

from . import board
from . import tutor as tutoring
from . import workspace as workspace_kit
from .contract import SentFile, UserQuery

MOST_TEXT_UP_FRONT = 12_000
"""The most characters of text files on screen that the rule sends whole,
all of them together, the focused one first. About 3,000 tokens of code.
`read_file` shows up to `workspace.MOST_CHARACTERS_SHOWN` (24,000) at once;
a file larger than this goes as its line, for the tutor or a decider."""

MOST_PREFILLED = 16_000
"""The most characters a decider's choices add, all together."""

MOST_PICTURES = 3
"""The most pictures that go with a question, the rule's and a decider's
together. The rule takes up to `screen.MOST_PICTURES_UP_FRONT` (two)."""

MOST_CANDIDATES = 16
"""The most reads a decider is asked about. Past it, the rest wait for the
tools: a question that could need any of twenty files is one the tutor
should look into itself."""

MOST_OTHER_FILES = 6
"""Of the files not on screen nor in a tab, how many a decider is asked
about: the smallest text files first, which are cheapest to send."""

DEADLINE_SECONDS = 1.0
"""How long a decider has. A round of the tutor's takes several seconds, so
a guess that saves one is worth up to about this; past it, the question
waits on a guess when it could already be on its way."""

THRESHOLD = 0.35
"""The probability at which a read goes. LOW ON PURPOSE: a read sent for
nothing costs its tokens, one left out costs a whole round. TypeSafe
suggests 0.3 for "no" and 0.7 for "yes"; this is nearer the first."""

RUN_CHARACTERS = 2_000
"""What a run's output is reckoned to add, before it is read."""

READ_QUESTION = "The tutor would answer the student's latest message better after seeing {about}."
"""The question a decider is asked about each candidate, yes being "send it"."""

READ_YES = (
    "The message is about it or refers to it, or a good answer depends on what it shows, "
    "and nothing else the tutor already has shows it."
)
READ_NO = "A good answer needs nothing from it, or what the tutor already has is enough."

MOST_RECENT_LINES = 4
"""How many lines of the conversation before the question a decider sees."""

MOST_RECENT_CHARACTERS = 400
"""How much of each of those lines."""

ReadTool = Literal["read_file", "read_board", "read_document", "read_run_output"]
Outcome = Literal["rule", "nothing to decide", "decided", "late", "failed"]


@dataclass(frozen=True)
class Read:
    """One read the tutor could make, as its tool would be called."""

    tool: ReadTool
    path: str
    picture: bool = False
    """For a board or a document: its picture, rather than its contents."""

    @property
    def key(self) -> str:
        """How the read is named in the record: `read_file main.py`."""
        return f"{self.tool} {self.path}" + (" picture" if self.picture else "")

    @staticmethod
    def from_key(key: str) -> Read | None:
        """The read a record names by `key`, or None for a key that names no
        read tool. Only a board's or a document's read can be of its picture,
        so a file whose own name ends in " picture" stays itself."""
        tool, _, path = key.partition(" ")
        if tool not in get_args(ReadTool) or not path:
            return None
        picture = tool in ("read_board", "read_document") and path.endswith(" picture")
        return Read(cast(ReadTool, tool), path.removesuffix(" picture") if picture else path, picture)


@dataclass(frozen=True)
class Candidate:
    """A read a decider is asked about."""

    read: Read
    about: str
    """What the tutor would see, in a phrase: `the text of notes.md (240
    characters), open in a tab behind`. Never the contents."""
    characters: int = 0
    pictures: int = 0


@dataclass(frozen=True)
class Settings:
    """How a deployment prefills (`deployed.PREFILL`)."""

    decider: Decider | None = None
    deadline: float = DEADLINE_SECONDS
    threshold: float = THRESHOLD
    most_text: int = MOST_TEXT_UP_FRONT
    """The rule's budget for text files (`rule_for_text`); 0 sends none."""


RULE_ONLY = Settings()
"""No decider: the rule alone."""

BEFORE_PREFILL = Settings(most_text=0)
"""What went before there was a prefill: small boards and documents, and no
text file. For an evaluation to measure the rule against."""


def settings_named(name: str) -> Settings:
    """Settings by a name an evaluation gives (`EVAL_PREFILL`): `before`,
    `rule`, or a decider's setting (`deciders.from_setting`), with the rule."""
    from llms.deciders import from_setting

    if name == "before":
        return BEFORE_PREFILL
    if name == "rule":
        return RULE_ONLY
    return Settings(decider=from_setting(name))


@dataclass(frozen=True)
class Record:
    """What the prefill did for one question: kept as `ChatPrefill`."""

    outcome: Outcome
    decider: str | None = None
    model: str | None = None
    """Who answered, as they named themselves (`Judgment.model`)."""
    milliseconds: int = 0
    """The whole prefill: choosing and reading."""
    decision_milliseconds: int | None = None
    """The decider alone, up to the deadline when it was late."""
    rule: tuple[str, ...] = ()
    """The rule's reads, by `Read.key`."""
    probabilities: Mapping[str, float] = field(default_factory=dict)
    """Every candidate's, by `Read.key`; one it did not answer is absent."""
    chosen: tuple[str, ...] = ()
    """The reads the decider added, by `Read.key`."""
    error: str | None = None
    cost: float | None = None
    screen: Mapping[str, Any] = field(default_factory=dict)
    """What the reads were chosen from (`screen_record`): kept so a read the
    tutor made afterwards can be told apart by where it was."""


def screen_record(
    query: UserQuery,
    files: Mapping[str, tuple[str, str, int]],
    sizes: Mapping[str, int],
    shown_above: Sequence[str],
    candidates: Sequence[Candidate],
    most_text: int,
) -> dict[str, Any]:
    """Where the person was when they asked, as the prefill saw it, for
    `ChatPrefill.screen`: the focused file, each file on screen once in
    screen order with its editor's kind and its size, the tabs behind, the
    files shown above a starter file, the rule's budget for text and the
    reads a decider would be asked about, a decider or not.

    WHY KEEP IT. A question's own rows name the files on screen by entry
    and nothing else (`ChatAttachment`): not which was focused, not the tabs
    behind, not how large each was. Without those, a read the tutor made
    afterwards (`ChatAnswer.parts`) cannot be told apart as one of the
    focused file, a tab behind or a file not open, nor checked against what
    the rule would have sent (`evals/reading.py`). Paths only, as `rule`
    already holds: never a file's text.

    `files` is the workspace's (`Inputs.files`); `sizes`, for boards and
    documents, how many characters their read tool answers with."""
    on_screen: list[dict[str, Any]] = []
    seen: set[str] = set()
    for one in query.files_on_screen:
        if one.path in seen:
            continue
        seen.add(one.path)
        kind, mime, size = files.get(one.path, ("", "", 0))
        on_screen.append(
            {
                "path": one.path,
                "kind": one.editor.kind,
                "size": sizes.get(one.path, size),
                "text": kind == "text",
                "picture": mime in tutoring.IMAGE_MIMES,
                "runs": len(dict.fromkeys(one.editor.execution_ids)),
            }
        )
    return {
        "focused": (query.focused_path or "").strip() or None,
        "on_screen": on_screen,
        "behind": [path for path in dict.fromkeys(query.background_tab_paths) if path not in seen],
        "shown_above": sorted(set(shown_above)),
        "text_budget": most_text,
        "candidates": [one.read.key for one in candidates],
    }


def sent_files(rule: Sequence[str], chosen: Sequence[str]) -> list[SentFile]:
    """What went with a question, by file, from the reads its record keeps
    (`Record.rule`, then `Record.chosen`, by `Read.key`): each file as its
    text or as a picture, once each. An image file read whole is a picture.
    What a run printed is not a file's, and is left out. For the transcript
    (`Turn.sent`): paths only, never what was in them."""
    sent: list[SentFile] = []
    for key in (*rule, *chosen):
        read = Read.from_key(key)
        if read is None or read.tool == "read_run_output":
            continue
        picture = read.picture or (
            read.tool == "read_file" and mimetypes.guess_type(read.path)[0] in tutoring.IMAGE_MIMES
        )
        one = SentFile(path=read.path, picture=picture)
        if one not in sent:
            sent.append(one)
    return sent


def rule_for_text(files: Sequence[tuple[str, int]], most: int = MOST_TEXT_UP_FRONT) -> tuple[str, ...]:
    """THE RULE for text files: of `files` (path and size, the focused one
    first), each that fits in what is left of `most` characters goes whole.
    An empty file goes as its line, which says so."""
    left = most
    whole: list[str] = []
    for path, size in files:
        if 0 < size <= left:
            whole.append(path)
            left -= size
    return tuple(whole)


def pick(
    candidates: Sequence[Candidate],
    probabilities: Mapping[str, float],
    threshold: float,
    most_characters: int = MOST_PREFILLED,
    most_pictures: int = MOST_PICTURES,
) -> tuple[Candidate, ...]:
    """What goes of what a decider answered: every candidate at or above
    `threshold`, most probable first, while it fits. `probabilities` are by
    `Read.key`."""
    ranked = sorted(
        (one for one in candidates if probabilities.get(one.read.key, 0.0) >= threshold),
        key=lambda one: -probabilities[one.read.key],
    )
    chosen: list[Candidate] = []
    characters = pictures = 0
    for one in ranked:
        if characters + one.characters > most_characters or pictures + one.pictures > most_pictures:
            continue
        chosen.append(one)
        characters += one.characters
        pictures += one.pictures
    return tuple(chosen)


def questions_for(candidates: Sequence[Candidate]) -> dict[str, Question]:
    """One question per candidate, keyed `q0`, `q1`, ...: keys every
    decision model accepts, and that say nothing of the files."""
    return {
        f"q{number}": Question(instructions=READ_QUESTION.format(about=one.about), true=READ_YES, false=READ_NO)
        for number, one in enumerate(candidates)
    }


def recent_lines(conversation: Sequence[tutoring.ChatMessage]) -> list[str]:
    """The last few lines before the question, each cut short: who said it,
    and what."""
    said = [one for one in conversation if one.role in ("user", "assistant")][:-1]
    lines: list[str] = []
    for one in said[-MOST_RECENT_LINES:]:
        text = " ".join(one.text.split())
        if len(text) > MOST_RECENT_CHARACTERS:
            text = text[: MOST_RECENT_CHARACTERS - 1] + "…"
        lines.append(f"{'student' if one.role == 'user' else 'tutor'}: {text}")
    return lines


def state_for(
    question: str,
    conversation: Sequence[tutoring.ChatMessage],
    where: str,
    already: Sequence[str],
) -> dict[str, Any]:
    """What a decider is shown. Short on purpose: a decision model judges
    worse with what is beside the point."""
    state: dict[str, Any] = {"the student's latest message": question}
    recent = recent_lines(conversation)
    if recent:
        state["the conversation before it"] = recent
    state["where the student is"] = where
    if already:
        state["what the tutor already has with the message"] = list(already)
    return state


async def decide(
    decider: Decider,
    state: Mapping[str, Any],
    candidates: Sequence[Candidate],
    deadline: float,
) -> tuple[Outcome, Judgment | None, str | None]:
    """Ask `decider` about every candidate, for at most `deadline` seconds:
    `decided` with its judgment (by `Read.key`), or `late` or `failed`."""
    questions = questions_for(candidates)
    try:
        judgment = await asyncio.wait_for(decider.judge(state, questions), deadline)
    except TimeoutError:
        return "late", None, None
    except DecisionError as reason:
        return "failed", None, str(reason)
    except Exception as reason:  # noqa: BLE001 -- a decider never fails a question
        return "failed", None, f"{type(reason).__name__}: {reason}"
    by_read = {
        candidates[int(key[1:])].read.key: probability
        for key, probability in judgment.probabilities.items()
        if key.startswith("q") and key[1:].isdigit() and int(key[1:]) < len(candidates)
    }
    return "decided", replace(judgment, probabilities=by_read), None


# -- the candidates ----------------------------------------------------------------


def _characters(size: int) -> str:
    return f"{size:,} character{'' if size == 1 else 's'}"


@dataclass(frozen=True)
class Inputs:
    """What the candidates are made from: the question, what of it the rule
    already sends, and the workspace's files (path to kind, mime and size)."""

    query: UserQuery
    boards: Sequence[tuple[str, dict[str, Any], str | None]] = ()
    """Each board on screen: its path, its items (`screen.board_summary`), its picture's digest."""
    documents: Sequence[tuple[str, str, int, str | None]] = ()
    """Each document on screen: its path, what it is (`document.brief`), its size, its picture's digest."""
    files: Mapping[str, tuple[str, str, int]] = field(default_factory=dict)
    """The workspace's files as the question sees them: path to (`text` or
    another kind, mime, size in bytes)."""
    starter_metadata: Mapping[str, str] = field(default_factory=dict)
    whole: frozenset[str] = frozenset()
    """Boards and documents the rule sends whole."""
    pictures: frozenset[str] = frozenset()
    """Boards whose picture the rule sends."""
    texts: frozenset[str] = frozenset()
    """Text files the rule sends whole."""


def candidates(inputs: Inputs) -> list[Candidate]:
    """Every read a decider is asked about, most likely first, at most
    `MOST_CANDIDATES`: what is on screen and the rule does not send, then
    what was run, the assignment beside a starter file, the tabs behind,
    and the smallest of the rest."""
    query = inputs.query
    focused = (query.focused_path or "").strip()
    out: list[Candidate] = []

    for path, summary, digest in inputs.boards:
        brief = board.brief(summary)
        if brief == "empty":
            continue
        if path not in inputs.whole:
            size = len(board.describe_board(path, summary))
            out.append(Candidate(Read("read_board", path), f"everything on the whiteboard {path} ({brief})", size))
        if digest is not None and path not in inputs.pictures:
            out.append(
                Candidate(Read("read_board", path, picture=True), f"the picture of the whiteboard {path}, as they see it", pictures=1)
            )
    for path, brief, size, digest in inputs.documents:
        if path not in inputs.whole:
            out.append(Candidate(Read("read_document", path), f"the document {path} ({brief}), in words and as its JSON", size))
        if digest is not None:
            out.append(
                Candidate(Read("read_document", path, picture=True), f"the picture of their editor showing {path}", pictures=1)
            )

    seen: set[str] = set()
    on_screen = [one for one in query.files_on_screen if one.editor.kind == "code"]
    on_screen.sort(key=lambda one: one.path != focused)
    for one in on_screen:
        if one.path in seen or one.path not in inputs.files:
            continue
        seen.add(one.path)
        kind, mime, size = inputs.files[one.path]
        if one.path in inputs.texts:
            continue
        if kind == "text" and 0 < size <= workspace_kit.MOST_BYTES_READ:
            shown = min(size, workspace_kit.MOST_CHARACTERS_SHOWN)
            out.append(Candidate(Read("read_file", one.path), f"the text of {one.path} ({_characters(size)}), open on their screen", shown))
        elif mime in tutoring.IMAGE_MIMES:
            out.append(Candidate(Read("read_file", one.path), f"the picture {one.path}, open on their screen", pictures=1))

    ran: set[str] = set()
    for one in query.files_on_screen:
        if one.editor.execution_ids and one.path not in ran and one.path in inputs.files:
            ran.add(one.path)
            out.append(Candidate(Read("read_run_output", one.path), f"what the latest run of {one.path} printed", RUN_CHARACTERS))

    for one in on_screen:
        shown_above = inputs.starter_metadata.get(one.path)
        if shown_above and shown_above in inputs.files and shown_above not in seen:
            seen.add(shown_above)
            kind, _, size = inputs.files[shown_above]
            if kind == "text" and 0 < size <= workspace_kit.MOST_BYTES_READ:
                out.append(
                    Candidate(
                        Read("read_file", shown_above),
                        f"{shown_above} ({_characters(size)}), shown above {one.path} as its instructions",
                        min(size, workspace_kit.MOST_CHARACTERS_SHOWN),
                    )
                )

    def a_text_file(path: str, where: str) -> Candidate | None:
        kind, mime, size = inputs.files[path]
        if kind == "text" and 0 < size <= workspace_kit.MOST_BYTES_READ:
            return Candidate(Read("read_file", path), f"the text of {path} ({_characters(size)}), {where}", min(size, workspace_kit.MOST_CHARACTERS_SHOWN))
        if mime in tutoring.IMAGE_MIMES:
            return Candidate(Read("read_file", path), f"the picture {path}, {where}", pictures=1)
        return None

    on_screen_paths = {one.path for one in query.files_on_screen}
    for path in dict.fromkeys(query.background_tab_paths):
        if path in seen or path in on_screen_paths or path not in inputs.files:
            continue
        seen.add(path)
        candidate = a_text_file(path, "open in a tab behind")
        if candidate is not None:
            out.append(candidate)

    rest = sorted(
        (path for path in inputs.files if path not in seen and path not in on_screen_paths),
        key=lambda path: (inputs.files[path][2], path),
    )
    others = 0
    for path in rest:
        if others >= MOST_OTHER_FILES:
            break
        candidate = a_text_file(path, "not open")
        if candidate is not None:
            out.append(candidate)
            others += 1

    return out[:MOST_CANDIDATES]


Clock = Callable[[], float]
"""What the prefill reads the time from: `time.monotonic`, or a test's."""
