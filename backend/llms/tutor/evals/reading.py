"""How the tutor reads: a read-only report, from what each answer keeps.

THE QUESTION IT ANSWERS. The prefill (`llms/tutor/prefill.py`) sends some
reads with a question so the tutor need not make them: each read the tutor
makes costs a round, and a round sends the whole prompt again. Whether that
pays is in the tables already. For each answer:

  WHAT WAS ON SCREEN     the focused file's kind (code, board, document), how
                         many files were on screen and how many tabs behind
                         (the question's rows, `ChatAttachment`);
  WHAT WENT UP FRONT     the rule's reads and a decider's (`ChatPrefill`,
                         `ChatPrefillRead`), named by path again at the
                         question's snapshot (`load`);
  WHAT THE TUTOR READ    every read tool it called, in order, and the round
                         of the tool loop it was called in (`ChatAnswer.parts`);
  WHAT IT COST           tokens (`ChatUsage`), dollars (the tokens at the
                         prices in `llms/prices.py`) and time (`ChatTiming`,
                         and `ChatPrefill.milliseconds`).

Each read is classified twice. By TARGET: the focused file, another file on
screen, a tab behind, the instructions shown above a starter file, a file not
open, a board's or a document's picture, what a run printed, the tutor's own
folders (`/course`, `/activity`, ...), or the workspace as a whole (a search,
a listing). And by COVERAGE: it went with the question already (a re-read);
the rule, at today's budget, would have sent it; a decider was asked about it
and said no (a miss); a decider was asked about it and did not answer, being
late or failing (a candidate, `prefill.candidates`); or neither. Without a
decider, what it would have been asked about is not kept.

WHAT THE TABLES CANNOT SHOW, said wherever it matters. A read sent up front
and not read again may have been needed or not: the tutor reading nothing
more is all that is observed, never whether the answer used it. And for an
answer written before a part kept its round (`round` in `ChatAnswer.parts`),
rounds are told apart only by the words between calls, so they are a lower
bound (marked "at least"). An answer with no prefill kept has its reads'
targets as "where unknown".

READ ONLY, AND AGGREGATES BY DEFAULT. Everything runs in one READ ONLY
transaction (`read_only`), on a connection whose every transaction is read
only besides (`scripts/tutor_reading.py`). What it prints is counts and
categories: never a question, an answer, a file's contents, a user or a
path, since a path can identify a student's work. Paths are read, to match
a read with the screen, and never leave this module.
"""

from __future__ import annotations

import json
import statistics
from collections import Counter
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Iterable, Mapping, Sequence

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from llms import prices
from llms.tutor import mounts, prefill
from llms.tutor.screen import BOARD, CODE

READ_TOOLS = (
    "read_file",
    "read_run_output",
    "search_files",
    "list_files",
    "file_history",
)
"""The tools that read what the student had when they asked. `view_document`
looks at the present, which nothing could have sent ahead, so it is counted
among the other tools."""

ROOTS = tuple(sorted({*mounts.AT.values(), mounts.OTHER_ACTIVITIES}))
"""The tutor's own folders, by the first part of a path."""

# -- what a read was of ---------------------------------------------------------------

FOCUSED = "focused file"
ON_SCREEN = "other file on screen"
BEHIND = "tab behind"
SHOWN_ABOVE = "instructions shown above a file"
NOT_OPEN = "file not open"
PICTURE = "board/document picture"
RUN = "run output"
FOLDERS = "tutor's own folders"
WORKSPACE = "workspace as a whole"
UNKNOWN_TARGET = "where unknown (no prefill kept)"

TARGETS = (FOCUSED, ON_SCREEN, BEHIND, SHOWN_ABOVE, NOT_OPEN, PICTURE, RUN, FOLDERS, WORKSPACE, UNKNOWN_TARGET)

# -- whether the prefill could have made it -------------------------------------------

SENT = "went up front (a re-read)"
RULE = "rule would send it"
MISSED = "decider said no (a miss)"
CANDIDATE = "candidate, not decided"
NEITHER = "neither"
UNKNOWN_COVERAGE = "unknown (no prefill kept)"

COVERAGES = (SENT, RULE, MISSED, CANDIDATE, NEITHER, UNKNOWN_COVERAGE)


def kind_of(editor_kind: str | None) -> str:
    """A file on screen as code, board or document: `EditorView.kind`."""
    if editor_kind is None:
        return "none"
    if editor_kind == CODE:
        return "code"
    if editor_kind == BOARD:
        return "board"
    return "document"


# -- one answer, as it was kept -------------------------------------------------------


@dataclass(frozen=True)
class Kept:
    """One answer and what was kept beside it, as `load` reads it: parts
    without their text or results, the prefill's row without its error."""

    model: str
    failure: str | None
    parts: Sequence[Mapping[str, Any]]
    """Each part's `type`, and for a tool its `name`, the parts of its
    `input` that say what it read (`path`, `file_path`, `picture`, `version`,
    `start_line`, `path_glob`), `ok`, and `round` when it was kept."""
    on_screen_entries: int
    """How many entries the question's rows name (`ChatAttachment`)."""
    cut_short: str | None = None
    """Stopped or interrupted (`ChatAnswer.cut_short`), so unfinished, though
    not failed."""
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    thinking_tokens: int | None = None
    cache_write_1h_tokens: int | None = None
    answered: datetime | None = None
    """When it ended, for what its model cost that day (`llms/prices.py`)."""
    first_ms: int | None = None
    total_ms: int | None = None
    prefill: Mapping[str, Any] | None = None
    """The `ChatPrefill` row's `decider`, `outcome`, `milliseconds` and
    `decision_milliseconds`, its reads as `rule`, `chosen` and
    `probabilities` by `prefill.Read.key`, and the `screen` they were
    chosen from (`load`); None when the answer has none."""

    @property
    def fixed_text(self) -> bool:
        """An answer said without asking a model (`Generations.answer_with`:
        a refusal), which has nothing to read and no prefill."""
        return self.prefill is None and not self.parts and self.total_ms == 0 and self.input_tokens is None


@dataclass(frozen=True)
class Read:
    """One read the tutor made, classified."""

    tool: str
    target: str
    coverage: str
    round: int
    round_exact: bool
    ok: bool
    probability: float | None = None
    """What a decider gave it, when one was asked about it."""


@dataclass(frozen=True)
class Reading:
    """One answer, classified: what was on screen, what went, what was read."""

    model: str
    prefill: str
    """Which prefill: `none kept`, `rule`, or the decider's setting."""
    text_budget: int | None
    failed: bool
    focused_kind: str
    """`code`, `board`, `document`, `none` (nothing focused) or `unknown`."""
    on_screen: int
    behind: int | None
    rounds: int
    rounds_exact: bool
    reads: tuple[Read, ...]
    other_tools: tuple[str, ...]
    sent: tuple[str, ...] = ()
    """The target of each read that went up front."""
    sent_reread: int = 0
    """Of those, how many the tutor read again itself."""
    outcome: str | None = None
    prefill_ms: int | None = None
    decision_ms: int | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int | None = None
    cache_write_tokens: int | None = None
    thinking_tokens: int | None = None
    dollars: float | None = None
    """What those tokens cost. None when nothing was counted, or the model
    has no price (`llms/prices.py`)."""
    first_ms: int | None = None
    total_ms: int | None = None

    @property
    def group(self) -> tuple[str, str, str]:
        budget = "-" if self.text_budget is None else f"{self.text_budget:,}"
        return (self.model, self.prefill, budget)


# -- classifying ------------------------------------------------------------------------


def _clean(path: Any) -> str:
    """A path as the tools read it: `./main.py` and `/main.py` are
    `main.py`; one in a folder of the tutor's keeps its slash."""
    name = str(path or "").strip()
    while name.startswith("./"):
        name = name[2:]
    if name.startswith("/") and "/" + name.strip("/").split("/")[0] in ROOTS:
        return "/" + name.strip("/")
    return name.strip("/")


def _in_folders(path: str) -> bool:
    return path.startswith("/") and "/" + path.strip("/").split("/")[0] in ROOTS


def _match(path: str, known: Iterable[str]) -> str:
    """The known path `path` names, as `workspace._resolve` would find it:
    the same path, or the one path that ends with it; else `path` itself."""
    known = list(dict.fromkeys(known))
    if path in known:
        return path
    ending = [one for one in known if one.endswith("/" + path)]
    return ending[0] if len(ending) == 1 else path


def parse_key(key: str) -> tuple[str, str, bool]:
    """A `prefill.Read.key` taken apart: its tool, its path, and whether it
    is a picture."""
    read = prefill.Read.from_key(key)
    if read is not None:
        return read.tool, read.path, read.picture
    tool, _, path = key.partition(" ")
    return tool, path, False


@dataclass(frozen=True)
class _Screen:
    """Where the person was, as `load` reads it back from the question's
    rows and snapshot."""

    focused: str | None
    files: Mapping[str, Mapping[str, Any]]
    """On screen, by path, in screen order."""
    behind: tuple[str, ...]
    shown_above: tuple[str, ...]
    text_budget: int
    candidates: frozenset[str]

    @classmethod
    def of(cls, kept: Mapping[str, Any]) -> _Screen:
        files = {str(one.get("path")): one for one in kept.get("on_screen") or []}
        return cls(
            focused=kept.get("focused"),
            files=files,
            behind=tuple(kept.get("behind") or ()),
            shown_above=tuple(kept.get("shown_above") or ()),
            text_budget=int(kept.get("text_budget") or 0),
            candidates=frozenset(kept.get("candidates") or ()),
        )

    def rule_would_send(self) -> frozenset[str]:
        """The text files the rule sends at today's budget
        (`prefill.MOST_TEXT_UP_FRONT`), from the sizes kept: what
        `build_up_front_context` gives `prefill.rule_for_text`."""
        texts = [
            (path, int(one.get("size") or 0))
            for path, one in sorted(self.files.items(), key=lambda item: item[0] != self.focused)
            if one.get("kind") == CODE and one.get("text")
        ]
        return frozenset(prefill.rule_for_text(texts, prefill.MOST_TEXT_UP_FRONT))


def _where(screen: _Screen, path: str) -> str:
    if _in_folders(path):
        return FOLDERS
    if path == screen.focused:
        return FOCUSED
    if path in screen.files:
        return ON_SCREEN
    if path in screen.behind:
        return BEHIND
    if path in screen.shown_above:
        return SHOWN_ABOVE
    return NOT_OPEN


def _resolve_run(screen: _Screen, tool_input: Mapping[str, Any], known: Sequence[str]) -> str | None:
    """The file whose runs `read_run_output` read: the one it names, else
    (it read the latest runs of any file) the focused one if it had runs
    shown, or the only file on screen that had. An approximation: without a
    path the tool reads the newest runs, whichever file they were of."""
    if tool_input.get("path"):
        return _match(_clean(tool_input["path"]), known)
    ran = [path for path, one in screen.files.items() if one.get("runs")]
    if screen.focused in ran:
        return screen.focused
    return ran[0] if len(ran) == 1 else None


def _target_and_key(
    tool: str, tool_input: Mapping[str, Any], screen: _Screen | None, known: Sequence[str]
) -> tuple[str, str | None, str | None]:
    """Where a read was (`TARGETS`), the `prefill.Read.key` the prefill would
    have made it as (None when it makes no such read), and why it could not
    have, when that is plain from the call alone."""
    path = _clean(tool_input.get("path"))
    if tool in ("search_files", "list_files"):
        scope = _clean(tool_input.get("path_glob") if tool == "search_files" else tool_input.get("path"))
        return (FOLDERS if _in_folders(scope) else WORKSPACE), None, "a search or a listing"
    if tool == "read_run_output":
        if screen is None:
            return RUN, None, None
        ran = _resolve_run(screen, tool_input, known)
        return RUN, (f"read_run_output {ran}" if ran else None), None
    # read_file, file_history
    if _in_folders(path):
        return FOLDERS, None, "in the tutor's own folders"
    if screen is None:
        return (PICTURE if tool_input.get("picture") else UNKNOWN_TARGET), None, None
    resolved = _match(path, known)
    why = "a file's history" if tool == "file_history" else ("an earlier version" if tool_input.get("version") is not None else None)
    if why is None and tool_input.get("picture"):
        return PICTURE, prefill.Read("read_file", resolved, picture=True).key, None
    return _where(screen, resolved), (None if why else f"read_file {resolved}"), why


def _rounds(parts: Sequence[Mapping[str, Any]], is_unfinished: bool) -> tuple[list[tuple[int, bool]], int, bool]:
    """Each tool part's round, how many rounds the answer took, and whether
    that is exact.

    A PART KEEPS ITS ROUND since it was kept (`tutor._converse`). Before,
    only the words between calls tell rounds apart: the loop records a
    round's words before its calls, so words between two calls always mean
    a new round, but two calls with nothing said between them may be one
    round or two. Then each call's round, and the count, are at least what
    is given. The answer's last round calls nothing, so a finished answer
    took one more round than its last call's; one that failed or was cut
    short may have ended in a round of calls."""
    tools = [one for one in parts if one.get("type") == "tool"]
    if not tools:
        return [], 1, True
    if all(isinstance(one.get("round"), int) for one in tools):
        rounds = [(int(one["round"]), True) for one in tools]
        last = max(number for number, _ in rounds)
        return rounds, last + (1 if is_unfinished else 2), not is_unfinished
    rounds, group, after_words = [], 0, False
    for one in parts:
        if one.get("type") == "tool":
            if after_words and rounds:
                group += 1
            after_words = False
            rounds.append((group, False))
        else:
            after_words = True
    return rounds, group + (1 if is_unfinished else 2), False


def classify(kept: Kept) -> Reading:
    """One answer, classified: see the module's docstring."""
    row = kept.prefill
    screen = _Screen.of(row["screen"]) if row is not None and row.get("screen") else None
    rule_keys = list(row.get("rule") or []) if row is not None else []
    chosen_keys = list(row.get("chosen") or []) if row is not None else []
    sent_keys = set(rule_keys) | set(chosen_keys)
    probabilities: Mapping[str, float] = (row.get("probabilities") or {}) if row is not None else {}
    known: list[str] = []
    if screen is not None:
        known = [
            *screen.files,
            *screen.behind,
            *screen.shown_above,
            *(parse_key(key)[1] for key in (*screen.candidates, *sent_keys, *probabilities)),
        ]
    rule_would = screen.rule_would_send() if screen is not None else frozenset()

    rounds, total_rounds, exact = _rounds(kept.parts, kept.failure is not None or kept.cut_short is not None)
    tool_parts = [one for one in kept.parts if one.get("type") == "tool"]
    reads: list[Read] = []
    others: list[str] = []
    for part, (number, number_exact) in zip(tool_parts, rounds):
        name = str(part.get("name") or "")
        if name not in READ_TOOLS:
            others.append(name)
            continue
        tool_input = part.get("input") or {}
        target, key, why = _target_and_key(name, tool_input, screen, known)
        probability = probabilities.get(key) if key is not None else None
        if why is not None or target in (FOLDERS, WORKSPACE):
            coverage = NEITHER
        elif screen is None:
            coverage = UNKNOWN_COVERAGE
        elif key in sent_keys:
            coverage = SENT
        elif key is not None and key.startswith("read_file ") and parse_key(key)[1] in rule_would:
            coverage = RULE
        elif probability is not None:
            coverage = MISSED
        elif key in screen.candidates:
            coverage = CANDIDATE
        else:
            coverage = NEITHER
        reads.append(
            Read(
                tool=name,
                target=target,
                coverage=coverage,
                round=number,
                round_exact=number_exact,
                ok=part.get("ok") is not False,
                probability=probability,
            )
        )

    sent: list[str] = []
    read_keys: set[str] = set()
    for part in tool_parts:
        name = str(part.get("name") or "")
        if name in ("read_file", "read_run_output"):
            _, key, why = _target_and_key(name, part.get("input") or {}, screen, known)
            if key is not None and why is None:
                read_keys.add(key)
    for key in dict.fromkeys([*rule_keys, *chosen_keys]):
        tool, path, picture = parse_key(key)
        if screen is None:
            sent.append(PICTURE if picture else (RUN if tool == "read_run_output" else UNKNOWN_TARGET))
        elif picture:
            sent.append(PICTURE)
        elif tool == "read_run_output":
            sent.append(RUN)
        else:
            sent.append(_where(screen, path))

    focused_kind = "unknown"
    if screen is not None:
        focused = screen.files.get(screen.focused or "")
        focused_kind = kind_of(focused.get("kind")) if focused is not None else "none"
    return Reading(
        model=kept.model,
        prefill="none kept" if row is None else (row.get("decider") or "rule"),
        text_budget=None if screen is None else screen.text_budget,
        failed=kept.failure is not None,
        focused_kind=focused_kind,
        on_screen=len(screen.files) if screen is not None else kept.on_screen_entries,
        behind=len(screen.behind) if screen is not None else None,
        rounds=total_rounds,
        rounds_exact=exact,
        reads=tuple(reads),
        other_tools=tuple(others),
        sent=tuple(sent),
        sent_reread=sum(1 for key in dict.fromkeys([*rule_keys, *chosen_keys]) if key in read_keys),
        outcome=None if row is None else row.get("outcome"),
        prefill_ms=None if row is None else row.get("milliseconds"),
        decision_ms=None if row is None else row.get("decision_milliseconds"),
        input_tokens=kept.input_tokens,
        output_tokens=kept.output_tokens,
        cache_read_tokens=kept.cache_read_tokens,
        cache_write_tokens=kept.cache_write_tokens,
        thinking_tokens=kept.thinking_tokens,
        dollars=prices.dollars(kept.model, kept, (kept.answered or datetime.now(timezone.utc)).date()),
        first_ms=kept.first_ms,
        total_ms=kept.total_ms,
    )


# -- summing up -------------------------------------------------------------------------


def _mean(values: Sequence[float | int | None]) -> float | None:
    present = [value for value in values if value is not None]
    return sum(present) / len(present) if present else None


def _percentile(values: Sequence[int | None], fraction: float) -> int | None:
    present = sorted(value for value in values if value is not None)
    if not present:
        return None
    return present[min(len(present) - 1, int(fraction * len(present)))]


def _bucket(number: int, top: int) -> str:
    return f"{top}+" if number >= top else str(number)


@dataclass
class Summary:
    """One group's counts: a model, a prefill and its text budget."""

    group: tuple[str, str, str]
    answers: int = 0
    failed: int = 0
    focused: Counter[str] = field(default_factory=Counter)
    on_screen: Counter[str] = field(default_factory=Counter)
    behind: Counter[str] = field(default_factory=Counter)
    rounds: Counter[str] = field(default_factory=Counter)
    rounds_exact: int = 0
    rounds_mean: float = 0.0
    reads: int = 0
    reads_failed: int = 0
    by_tool: Counter[str] = field(default_factory=Counter)
    by_target: Counter[str] = field(default_factory=Counter)
    by_coverage: Counter[str] = field(default_factory=Counter)
    target_by_coverage: Counter[tuple[str, str]] = field(default_factory=Counter)
    by_round: Counter[str] = field(default_factory=Counter)
    other_tools: Counter[str] = field(default_factory=Counter)
    with_prefill: int = 0
    outcomes: Counter[str] = field(default_factory=Counter)
    sent: Counter[str] = field(default_factory=Counter)
    sent_reread: int = 0
    misses: Counter[str] = field(default_factory=Counter)
    """By the probability the decider gave, in tenths."""
    numbers: dict[str, float | int | None] = field(default_factory=dict)

    def as_json(self) -> dict[str, Any]:
        def plain(counter: Counter[Any]) -> dict[str, int]:
            return {" / ".join(key) if isinstance(key, tuple) else str(key): count for key, count in sorted(counter.items())}

        return {
            "model": self.group[0],
            "prefill": self.group[1],
            "text_budget": self.group[2],
            "answers": self.answers,
            "failed": self.failed,
            "focused": plain(self.focused),
            "files_on_screen": plain(self.on_screen),
            "tabs_behind": plain(self.behind),
            "rounds": plain(self.rounds),
            "rounds_exact": self.rounds_exact,
            "rounds_mean": self.rounds_mean,
            "reads": self.reads,
            "reads_failed": self.reads_failed,
            "by_tool": plain(self.by_tool),
            "by_target": plain(self.by_target),
            "by_coverage": plain(self.by_coverage),
            "target_by_coverage": plain(self.target_by_coverage),
            "by_round": plain(self.by_round),
            "other_tools": plain(self.other_tools),
            "with_prefill": self.with_prefill,
            "outcomes": plain(self.outcomes),
            "sent": plain(self.sent),
            "sent_reread": self.sent_reread,
            "misses_by_probability": plain(self.misses),
            **self.numbers,
        }


def summarize(readings: Sequence[Reading]) -> list[Summary]:
    """The readings' counts, one `Summary` per group, then one for all
    of them together when there is more than one group."""
    groups: dict[tuple[str, str, str], list[Reading]] = {}
    for one in readings:
        groups.setdefault(one.group, []).append(one)
    if len(groups) > 1:
        groups[("all", "all", "-")] = list(readings)
    return [_summarize(group, members) for group, members in groups.items()]


def _summarize(group: tuple[str, str, str], readings: Sequence[Reading]) -> Summary:
    out = Summary(group=group, answers=len(readings))
    for one in readings:
        out.failed += one.failed
        out.focused[one.focused_kind] += 1
        out.on_screen[_bucket(one.on_screen, 3)] += 1
        out.behind["unknown" if one.behind is None else _bucket(one.behind, 3)] += 1
        out.rounds[_bucket(one.rounds, 4)] += 1
        out.rounds_exact += one.rounds_exact
        for read in one.reads:
            out.reads += 1
            out.reads_failed += not read.ok
            out.by_tool[read.tool] += 1
            out.by_target[read.target] += 1
            out.by_coverage[read.coverage] += 1
            out.target_by_coverage[(read.target, read.coverage)] += 1
            out.by_round[_bucket(read.round + 1, 4) + ("" if read.round_exact else " (at least)")] += 1
            if read.coverage == MISSED and read.probability is not None:
                tenth = min(9, int(read.probability * 10))
                out.misses[f"{tenth / 10:.1f}-{(tenth + 1) / 10:.1f}"] += 1
        out.other_tools.update(one.other_tools)
        if one.outcome is not None:
            out.with_prefill += 1
            out.outcomes[one.outcome] += 1
            out.sent.update(one.sent)
            out.sent_reread += one.sent_reread
    count = len(readings) or 1
    out.rounds_mean = round(sum(one.rounds for one in readings) / count, 2)
    out.numbers = {
        "reads_per_answer": round(out.reads / count, 2),
        "sent_per_prefilled_answer": round(sum(out.sent.values()) / out.with_prefill, 2) if out.with_prefill else None,
        "input_tokens_mean": _rounded(_mean([one.input_tokens for one in readings])),
        "output_tokens_mean": _rounded(_mean([one.output_tokens for one in readings])),
        "cache_read_tokens_mean": _rounded(_mean([one.cache_read_tokens for one in readings])),
        "cache_write_tokens_mean": _rounded(_mean([one.cache_write_tokens for one in readings])),
        "thinking_tokens_mean": _rounded(_mean([one.thinking_tokens for one in readings])),
        "answers_with_usage": sum(1 for one in readings if one.input_tokens is not None or one.output_tokens is not None),
        "dollars_mean": _mean([one.dollars for one in readings]),
        "dollars_most": max((one.dollars for one in readings if one.dollars is not None), default=None),
        "dollars_total": sum(one.dollars for one in readings if one.dollars is not None),
        "answers_with_price": sum(1 for one in readings if one.dollars is not None),
        "first_ms_median": _median([one.first_ms for one in readings]),
        "first_ms_p90": _percentile([one.first_ms for one in readings], 0.9),
        "total_ms_median": _median([one.total_ms for one in readings]),
        "total_ms_p90": _percentile([one.total_ms for one in readings], 0.9),
        "prefill_ms_median": _median([one.prefill_ms for one in readings]),
        "prefill_ms_p90": _percentile([one.prefill_ms for one in readings], 0.9),
        "decision_ms_median": _median([one.decision_ms for one in readings]),
        "decision_ms_p90": _percentile([one.decision_ms for one in readings], 0.9),
    }
    return out


def _rounded(value: float | None) -> float | None:
    return None if value is None else round(value, 1)


def _median(values: Sequence[int | None]) -> int | None:
    present = [value for value in values if value is not None]
    return round(statistics.median(present)) if present else None


# -- the page -----------------------------------------------------------------------------


def _counts(counter: Counter[str], order: Sequence[str] = ()) -> str:
    if not counter:
        return "-"
    keys = [key for key in order if key in counter] + sorted(key for key in counter if key not in order)
    return ", ".join(f"{key}: {counter[key]}" for key in keys)


def _number(value: float | int | None, unit: str = "") -> str:
    if value is None:
        return "-"
    return f"{value:,.0f}{unit}" if isinstance(value, int) or float(value).is_integer() else f"{value:,.1f}{unit}"


def _dollars(value: float | None) -> str:
    return "-" if value is None else f"${value:,.4f}" if value < 1 else f"${value:,.2f}"


def as_text(summaries: Sequence[Summary], readings: Sequence[Reading] = (), each: bool = False, skipped: int = 0) -> str:
    """The report as plain text, in Markdown: counts and categories only.
    With `each`, a line per answer too, numbered in the order asked, with
    no id, text or path."""
    lines = ["# How the tutor reads", ""]
    lines.append(
        f"{sum(1 for _ in readings)} answers"
        + (f" ({skipped} said without asking a model, left out)" if skipped else "")
        + ". Counts only: no question, answer, file, user or path."
    )
    if not summaries:
        lines += ["", "Nothing to report."]
        return "\n".join(lines)
    lines += [
        "",
        "| model | prefill | text budget | answers | rounds (mean) | reads per answer | sent per answer | input tokens | output tokens | cache read | dollars per answer | total ms (median) | prefill ms (median, p90) |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for one in summaries:
        n = one.numbers
        lines.append(
            f"| {one.group[0]} | {one.group[1]} | {one.group[2]} | {one.answers} | {one.rounds_mean:.2f} | "
            f"{_number(n['reads_per_answer'])} | {_number(n['sent_per_prefilled_answer'])} | "
            f"{_number(n['input_tokens_mean'])} | {_number(n['output_tokens_mean'])} | {_number(n['cache_read_tokens_mean'])} | "
            f"{_dollars(n['dollars_mean'])} | {_number(n['total_ms_median'])} | {_number(n['prefill_ms_median'])}, {_number(n['prefill_ms_p90'])} |"
        )
    for one in summaries:
        n = one.numbers
        lines += ["", f"## {one.group[0]} · prefill {one.group[1]} · text budget {one.group[2]}", ""]
        lines.append(f"- answers: {one.answers} ({one.failed} failed)")
        lines.append(f"- answers by the focused file's kind: {_counts(one.focused, ('code', 'board', 'document', 'none', 'unknown'))}")
        lines.append(f"- answers by files on screen: {_counts(one.on_screen)}; by tabs behind: {_counts(one.behind)}")
        lines.append(
            f"- answers by rounds: {_counts(one.rounds)} (mean {one.rounds_mean:.2f};"
            f" exact for {one.rounds_exact} of {one.answers}, the rest at least)"
        )
        lines.append(f"- reads the tutor made: {one.reads} ({one.reads_failed} answered with an error)")
        lines.append(f"  - by tool: {_counts(one.by_tool, READ_TOOLS)}")
        lines.append(f"  - by the round they were made in: {_counts(one.by_round)}")
        lines.append(f"  - by target: {_counts(one.by_target, TARGETS)}")
        lines.append(f"  - by coverage: {_counts(one.by_coverage, COVERAGES)}")
        if one.other_tools:
            lines.append(f"- other tools: {_counts(one.other_tools)}")
        if one.with_prefill:
            sent = sum(one.sent.values())
            lines.append(f"- prefill kept for {one.with_prefill}: {_counts(one.outcomes)}")
            lines.append(f"  - went up front: {sent} ({_counts(one.sent, TARGETS)})")
            lines.append(
                f"  - of those, read again by the tutor: {one.sent_reread}; not read again: {sent - one.sent_reread}"
                " (needed or not cannot be told from these tables)"
            )
            if one.misses:
                lines.append(f"  - misses, by the probability the decider gave: {_counts(one.misses)}")
            lines.append(
                f"  - prefill ms: median {_number(n['prefill_ms_median'])}, p90 {_number(n['prefill_ms_p90'])};"
                f" decider ms: median {_number(n['decision_ms_median'])}, p90 {_number(n['decision_ms_p90'])}"
            )
        lines.append(
            f"- tokens per answer (mean, of {n['answers_with_usage']} with usage): input {_number(n['input_tokens_mean'])},"
            f" output {_number(n['output_tokens_mean'])}, cache read {_number(n['cache_read_tokens_mean'])},"
            f" cache write {_number(n['cache_write_tokens_mean'])}"
            f" (of the output, thinking {_number(n['thinking_tokens_mean'])}, where the provider says)"
        )
        unpriced = one.answers - (n["answers_with_price"] or 0)
        lines.append(
            f"- cost, from those tokens and the prices in llms/prices.py: {_dollars(n['dollars_total'])} in all,"
            f" {_dollars(n['dollars_mean'])} an answer (mean), {_dollars(n['dollars_most'])} the most"
            + (f"; {unpriced} left out, with no usage kept or no price for their model" if unpriced else "")
        )
        lines.append(
            f"- time: first character median {_number(n['first_ms_median'])} ms (p90 {_number(n['first_ms_p90'])}),"
            f" whole answer median {_number(n['total_ms_median'])} ms (p90 {_number(n['total_ms_p90'])})"
        )
        if one.target_by_coverage:
            lines += ["", "| target | " + " | ".join(COVERAGES) + " |", "| --- |" + " --- |" * len(COVERAGES)]
            for target in TARGETS:
                row = [one.target_by_coverage.get((target, coverage), 0) for coverage in COVERAGES]
                if any(row):
                    lines.append(f"| {target} | " + " | ".join(str(count) for count in row) + " |")
    if each:
        lines += ["", "## Each answer", ""]
        for number, one in enumerate(readings, 1):
            read_list = "; ".join(
                f"r{read.round + 1}{'' if read.round_exact else '+'} {read.tool} ({read.target}, {read.coverage})" for read in one.reads
            )
            lines.append(
                f"{number}. {one.model} · {one.prefill} · focused {one.focused_kind}, {one.on_screen} on screen,"
                f" {'?' if one.behind is None else one.behind} behind · {len(one.sent)} sent ·"
                f" rounds {one.rounds}{'' if one.rounds_exact else '+'} · reads: {read_list or 'none'}"
                f" · tokens in {_number(one.input_tokens)} out {_number(one.output_tokens)}"
            )
    return "\n".join(lines)


def as_json(summaries: Sequence[Summary]) -> str:
    return json.dumps([one.as_json() for one in summaries], indent=1)


# -- reading the tables, read only --------------------------------------------------------


@asynccontextmanager
async def read_only(engine: AsyncEngine) -> AsyncIterator[AsyncConnection]:
    """A connection in one READ ONLY transaction, at one snapshot (REPEATABLE
    READ, so every query sees the same moment), with a statement timeout,
    rolled back however it ends. Postgres refuses any write in it."""
    async with engine.connect() as connection:
        try:
            await connection.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"))
            await connection.execute(text("SET LOCAL statement_timeout = '120s'"))
            yield connection
        finally:
            await connection.rollback()


INPUT_KEYS = ("path", "file_path", "picture", "version", "start_line", "path_glob")
"""What of a tool call's input `load` reads: what says which file it read.
Never `pattern`, `find`, `replace` or anything else a student or the tutor
wrote."""

_PARTS = (
    "CASE WHEN jsonb_typeof(a.parts) = 'array' THEN ("
    " SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object("
    "  'type', part->>'type', 'name', part->>'name', 'round', part->'round', 'ok', part->'result'->'ok',"
    "  'input', jsonb_strip_nulls(jsonb_build_object("
    + ", ".join(f"'{key}', part->'input'->'{key}'" for key in INPUT_KEYS)
    + "))))"
    " ORDER BY position)"
    " FROM jsonb_array_elements(a.parts) WITH ORDINALITY AS each_part(part, position)"
    ") END"
)
"""Each part of an answer without its words or its results: a tool's name,
round, outcome and what it read. The texts never leave the database."""

QUERY = f"""
SELECT a.model, a.failure, a.cut_short, {_PARTS} AS parts,
    q.id AS question_id, q.workspace_id, q.user_id, q.snapshot,
    (SELECT count(DISTINCT c.entry_id) FROM wsfs_chat_attachments c
        WHERE c.message_id = q.id AND c.editor IS NOT NULL) AS on_screen,
    u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens,
    u.thinking_tokens, u.cache_write_1h_tokens, a.timestamp AS answered,
    t.first_ms, t.total_ms,
    p.id AS prefill_id, p.decider, p.outcome, p.milliseconds, p.decision_milliseconds, p.text_budget
FROM wsfs_chat_answers a
JOIN wsfs_chat_questions q ON q.id = a.message_id
LEFT JOIN wsfs_chat_usage u ON u.answer_id = a.id
LEFT JOIN wsfs_chat_timings t ON t.answer_id = a.id
LEFT JOIN wsfs_chat_prefills p ON p.answer_id = a.id
WHERE {{where}}
ORDER BY q.timestamp, q.id
"""

SCREENS = """
SELECT message_id, entry_id, editor, focused, count(execution_id) AS runs
FROM wsfs_chat_attachments WHERE message_id = ANY(:questions)
GROUP BY message_id, entry_id, editor, focused
"""
"""What was in front of each person: a file on screen per editor (its runs
counted), and each tab behind (no editor)."""

READS = """
SELECT prefill_id, entry_id, execution_id IS NOT NULL AS run, picture, rule, sent, probability
FROM wsfs_chat_prefill_reads WHERE prefill_id = ANY(:prefills)
"""


def _json(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


class _Files:
    """Each question's files as its snapshot has them, read the way the
    tutor's reads find them (`workspace._files_at_snapshot`, else the files
    as they are now), once per snapshot: by entry, the path and size and
    whether it is text or a picture. Paths are read only to be matched
    with the tutor's reads, and never leave this module."""

    def __init__(self, connection: AsyncConnection) -> None:
        self.connection = connection
        self.known: dict[tuple[Any, Any, Any], dict[Any, tuple[str, int, bool, bool]]] = {}
        self.metadata: dict[Any, Mapping[str, str]] = {}

    async def of(self, workspace_id: Any, user_id: Any, snapshot: Any) -> dict[Any, tuple[str, int, bool, bool]]:
        key = (workspace_id, user_id, snapshot)
        if key not in self.known:
            from sqlmodel.ext.asyncio.session import AsyncSession

            from llms.tutor import tutor as tutoring
            from llms.tutor import workspace as workspace_kit
            from wsfs.service import Workspaces

            schema = Workspaces()
            async with AsyncSession(bind=self.connection) as session:
                found = await workspace_kit._files_at_snapshot(  # pyright: ignore[reportPrivateUsage]
                    session, schema, workspace_id, user_id, snapshot
                ) or await workspace_kit._current_files(session, schema, workspace_id, snapshot)  # pyright: ignore[reportPrivateUsage]
            self.known[key] = {
                one.entry: (
                    path,
                    one.content.size if one.content is not None else 0,
                    one.content is not None and one.content.kind == "text",
                    one.content is not None and one.content.mime in tutoring.IMAGE_MIMES,
                )
                for path, one in found.files.items()
            }
        return self.known[key]

    async def shown_above(self, workspace_id: Any) -> Mapping[str, str]:
        """The instructions shown above each starter file, as the work has
        them now (`starter_files.metadata_in_work`)."""
        if workspace_id not in self.metadata:
            from sqlmodel.ext.asyncio.session import AsyncSession

            from routes.workspace import starter_files

            async with AsyncSession(bind=self.connection) as session:
                self.metadata[workspace_id] = await starter_files.metadata_in_work(session, workspace_id)
        return self.metadata[workspace_id]


def _key(path: str, editor: str | None, run: bool, picture: bool, image: bool) -> str:
    """The `prefill.Read.key` a kept read names, from what its row and the
    screen say: a run's output, a document's picture, or a file read whole."""
    if run:
        return f"read_run_output {path}"
    is_document = editor not in (None, CODE)
    return prefill.Read("read_file", path, picture=is_document and picture and not image).key


async def load(connection: AsyncConnection, since: datetime | None = None, until: datetime | None = None) -> list[Kept]:
    """Every answer to a question asked in [`since`, `until`), oldest first.

    WHAT WAS ON SCREEN AND WHAT WENT are kept by entry (`ChatAttachment`,
    `ChatPrefillRead`); here they are named by path again, at the question's
    snapshot, for `classify` to match the tutor's own reads with."""
    conditions, params = ["true"], {}
    if since is not None:
        conditions.append("q.timestamp >= :since")
        params["since"] = since
    if until is not None:
        conditions.append("q.timestamp < :until")
        params["until"] = until
    return await _load(connection, " AND ".join(conditions), params)


async def prefill_of(connection: AsyncConnection, answer_id: Any) -> Mapping[str, Any] | None:
    """One answer's prefill as `Kept.prefill` has it, its reads by
    `prefill.Read.key`; None when it kept none. For an evaluation's report
    (`evals/runner.py`)."""
    [one] = await _load(connection, "a.id = :answer", {"answer": answer_id})
    return one.prefill


async def _load(connection: AsyncConnection, where: str, params: Mapping[str, Any]) -> list[Kept]:
    rows = (await connection.execute(text(QUERY.format(where=where)), dict(params))).mappings().all()
    prefilled_rows = [row for row in rows if row["prefill_id"] is not None]
    screens: dict[Any, list[Mapping[Any, Any]]] = {}
    reads: dict[Any, list[Mapping[Any, Any]]] = {}
    if prefilled_rows:
        for one in (
            await connection.execute(text(SCREENS), {"questions": [row["question_id"] for row in prefilled_rows]})
        ).mappings():
            screens.setdefault(one["message_id"], []).append(one)
        for one in (
            await connection.execute(text(READS), {"prefills": [row["prefill_id"] for row in prefilled_rows]})
        ).mappings():
            reads.setdefault(one["prefill_id"], []).append(one)

    files = _Files(connection)
    out: list[Kept] = []
    for row in rows:
        prefilled = None
        if row["prefill_id"] is not None:
            by_entry = await files.of(row["workspace_id"], row["user_id"], row["snapshot"])
            shown = screens.get(row["question_id"], [])
            editors = {one["entry_id"]: one["editor"] for one in shown if one["editor"] is not None}

            def path_of(entry: Any) -> str:
                return by_entry[entry][0] if entry in by_entry else f"(a file no longer there: {entry})"

            on_screen = [
                {
                    "path": path_of(one["entry_id"]),
                    "kind": one["editor"],
                    "size": by_entry.get(one["entry_id"], ("", 0, False, False))[1],
                    "text": by_entry.get(one["entry_id"], ("", 0, False, False))[2],
                    "picture": by_entry.get(one["entry_id"], ("", 0, False, False))[3],
                    "runs": int(one["runs"] or 0),
                }
                for one in shown
                if one["editor"] is not None
            ]
            focused = next((path_of(one["entry_id"]) for one in shown if one["focused"]), None)
            metadata = (
                await files.shown_above(row["workspace_id"]) if any(one["kind"] == CODE for one in on_screen) else {}
            )
            keyed = [
                (
                    _key(
                        path_of(one["entry_id"]),
                        editors.get(one["entry_id"]),
                        bool(one["run"]),
                        bool(one["picture"]),
                        by_entry.get(one["entry_id"], ("", 0, False, False))[3],
                    ),
                    one,
                )
                for one in reads.get(row["prefill_id"], [])
            ]
            prefilled = {
                "decider": row["decider"],
                "outcome": row["outcome"],
                "milliseconds": row["milliseconds"],
                "decision_milliseconds": row["decision_milliseconds"],
                "rule": [key for key, one in keyed if one["rule"]],
                "chosen": [key for key, one in keyed if one["sent"] and not one["rule"]],
                "probabilities": {key: float(one["probability"]) for key, one in keyed if one["probability"] is not None},
                "screen": {
                    "focused": focused,
                    "on_screen": on_screen,
                    "behind": [path_of(one["entry_id"]) for one in shown if one["editor"] is None],
                    "shown_above": sorted({above for path, above in metadata.items() if path in {one["path"] for one in on_screen}}),
                    "text_budget": row["text_budget"],
                    "candidates": [key for key, one in keyed if not one["rule"]],
                },
            }
        out.append(
            Kept(
                model=row["model"],
                failure=row["failure"],
                cut_short=row["cut_short"],
                parts=_json(row["parts"]) or [],
                on_screen_entries=int(row["on_screen"] or 0),
                input_tokens=row["input_tokens"],
                output_tokens=row["output_tokens"],
                cache_read_tokens=row["cache_read_tokens"],
                cache_write_tokens=row["cache_write_tokens"],
                thinking_tokens=row["thinking_tokens"],
                cache_write_1h_tokens=row["cache_write_1h_tokens"],
                answered=row["answered"],
                first_ms=row["first_ms"],
                total_ms=row["total_ms"],
                prefill=prefilled,
            )
        )
    return out


@dataclass(frozen=True)
class Report:
    readings: tuple[Reading, ...]
    summaries: tuple[Summary, ...]
    skipped: int
    """Answers said without asking a model (refusals), left out."""

    def as_text(self, each: bool = False) -> str:
        return as_text(self.summaries, self.readings, each=each, skipped=self.skipped)

    def as_json(self) -> str:
        return as_json(self.summaries)


async def report(engine: AsyncEngine, since: datetime | None = None, until: datetime | None = None) -> Report:
    """The report of every answer to a question asked in [`since`, `until`),
    read in one read-only transaction."""
    async with read_only(engine) as connection:
        kept = await load(connection, since, until)
    asked = [one for one in kept if not one.fixed_text]
    readings = [classify(one) for one in asked]
    return Report(readings=tuple(readings), summaries=tuple(summarize(readings)), skipped=len(kept) - len(asked))
