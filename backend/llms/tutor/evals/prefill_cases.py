"""Deciders, measured on questions whose needs are known (`prefill_cases.yaml`).

Cheaper than a whole evaluation (`runner.py`): no tutor answers, no
database. Each case is a question, where the person is, what the prefill's
rule already sends, and what else could be read (the candidates), with
what a good answer needs (`needed`) and what it may use (`optional`). Each
decider is asked about each case as the prefill would ask it
(`prefill.state_for`, `prefill.questions_for`), with no deadline, so its
real time is known, and scored:

  recall     of what was needed, how much it would have sent
  precision  of what it would have sent, how much was needed or optional
  late       how often it took longer than the deadline, and would have
             sent nothing

at the prefill's threshold and at others (`THRESHOLDS`), so the threshold
can be chosen from what each decider's probabilities mean.

    EVAL_DECIDERS="jev;claude-haiku-5-5;gemini-3.5-flash-lite" EVAL_REPEATS=3 \
    ./backend/cli/test.sh llms/tutor/evals/__tests__/prefill_cases.py

Semicolons between deciders: a comma joins several into one (`deciders.Several`).
"""

from __future__ import annotations

import json
import statistics
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import yaml

from llms.deciders import Decider, DecisionError
from llms.tutor import prefill
from llms.tutor.tutor import ChatMessage

CASES = Path(__file__).with_name("prefill_cases.yaml")

THRESHOLDS = (0.2, 0.35, 0.5, 0.7)
"""Where recall and precision are reported, the prefill's own among them."""


@dataclass(frozen=True)
class Case:
    name: str
    question: str
    where: str
    candidates: Mapping[str, str]
    """Each read's key (`prefill.Read.key`), to what the decider is told it is."""
    needed: frozenset[str]
    optional: frozenset[str] = frozenset()
    already: Sequence[str] = ()
    recent: Sequence[str] = ()
    """Lines before the question, each `student: ...` or `tutor: ...`."""

    def conversation(self) -> list[ChatMessage]:
        lines = [
            ChatMessage(role="user" if line.startswith("student:") else "assistant", text=line.split(":", 1)[1].strip())
            for line in self.recent
        ]
        return [*lines, ChatMessage(role="user", text=self.question)]

    def ask(self) -> tuple[dict[str, Any], list[prefill.Candidate], dict[str, Any]]:
        """The state, the candidates and the questions, as the prefill makes them."""
        candidates = [prefill.Candidate(_read(key), about) for key, about in self.candidates.items()]
        state = prefill.state_for(self.question, self.conversation(), self.where.strip(), list(self.already))
        return state, candidates, prefill.questions_for(candidates)


def _read(key: str) -> prefill.Read:
    tool, rest = key.split(" ", 1)
    picture = rest.endswith(" picture")
    return prefill.Read(tool, rest.removesuffix(" picture") if picture else rest, picture)  # pyright: ignore[reportArgumentType]


def load(path: Path = CASES) -> list[Case]:
    cases = []
    for one in yaml.safe_load(path.read_text()) or []:
        cases.append(
            Case(
                name=one["name"],
                question=one["question"],
                where=one["where"],
                candidates=dict(one["candidates"]),
                needed=frozenset(one.get("needed") or ()),
                optional=frozenset(one.get("optional") or ()),
                already=tuple(one.get("already") or ()),
                recent=tuple(one.get("recent") or ()),
            )
        )
    return cases


@dataclass
class Run:
    """One decider on one case, once."""

    decider: str
    case: Case
    probabilities: dict[str, float] = field(default_factory=dict)
    """By read key."""
    seconds: float = 0.0
    error: str | None = None
    cost: float | None = None
    model: str | None = None

    def chosen(self, threshold: float) -> set[str]:
        return {key for key, probability in self.probabilities.items() if probability >= threshold}


async def ask(decider: Decider, case: Case) -> Run:
    """`decider` on `case`, timed, without a deadline."""
    state, candidates, questions = case.ask()
    started = time.monotonic()
    run = Run(decider=decider.name, case=case)
    try:
        judgment = await decider.judge(state, questions)
    except DecisionError as reason:
        run.error = str(reason)
    except Exception as reason:  # noqa: BLE001 -- reported, not raised
        run.error = f"{type(reason).__name__}: {reason}"
    else:
        run.probabilities = {
            candidates[int(key[1:])].read.key: probability for key, probability in judgment.probabilities.items()
        }
        run.cost, run.model = judgment.cost, judgment.model
    run.seconds = time.monotonic() - started
    return run


@dataclass(frozen=True)
class Score:
    recall: float | None
    precision: float | None
    exact: int
    """Cases where it sent exactly what was needed, give or take the optional."""
    answered: int


def score(runs: Sequence[Run], threshold: float, deadline: float | None = None) -> Score:
    """Over `runs`: a late run (past `deadline`) or a failed one sends nothing."""
    needed = sent = right = wasted = exact = answered = 0
    for run in runs:
        on_time = run.error is None and (deadline is None or run.seconds <= deadline)
        chosen = run.chosen(threshold) if on_time else set()
        extra = chosen - run.case.needed - run.case.optional
        answered += on_time
        needed += len(run.case.needed)
        right += len(chosen & run.case.needed)
        sent += len(chosen)
        wasted += len(extra)
        exact += run.case.needed <= chosen and not extra
    return Score(
        recall=right / needed if needed else None,
        precision=(sent - wasted) / sent if sent else None,
        exact=exact,
        answered=answered,
    )


def _percent(value: float | None) -> str:
    return "-" if value is None else f"{value:.0%}"


def _ms(seconds: Sequence[float], q: float) -> str:
    if not seconds:
        return "-"
    ordered = sorted(seconds)
    return f"{ordered[min(len(ordered) - 1, int(q * len(ordered)))] * 1000:,.0f}"


def as_markdown(runs: Sequence[Run], deadline: float = prefill.DEADLINE_SECONDS) -> str:
    by_decider: dict[str, list[Run]] = {}
    for run in runs:
        by_decider.setdefault(run.decider, []).append(run)
    lines = [
        "# Deciders on the prefill's cases",
        "",
        f"Each case asks which reads a good answer needs. Scored at the prefill's threshold ({prefill.THRESHOLD})"
        f" with its deadline ({deadline:.1f} s): a decider past it sends nothing.",
        "",
        "| decider | runs | failed | late | ms p50 | ms p95 | ms max | recall | precision | exactly right | cost per run |",
        "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for name, mine in by_decider.items():
        timed = [run.seconds for run in mine if run.error is None]
        failed = sum(1 for run in mine if run.error is not None)
        late = sum(1 for run in mine if run.error is None and run.seconds > deadline)
        on_time = score(mine, prefill.THRESHOLD, deadline)
        costs = [run.cost for run in mine if run.cost is not None]
        cost = f"${statistics.mean(costs):.6f}" if costs else "-"
        lines.append(
            f"| {name} | {len(mine)} | {failed} | {late} | {_ms(timed, 0.5)} | {_ms(timed, 0.95)} | {_ms(timed, 1.0)}"
            f" | {_percent(on_time.recall)} | {_percent(on_time.precision)} | {on_time.exact}/{len(mine)} | {cost} |"
        )
    lines += ["", "## By threshold, without the deadline", "", "| decider | " + " | ".join(f"{t}: recall / precision" for t in THRESHOLDS) + " |"]
    lines.append("| --- |" + " --- |" * len(THRESHOLDS))
    for name, mine in by_decider.items():
        cells = []
        for threshold in THRESHOLDS:
            one = score(mine, threshold)
            cells.append(f"{_percent(one.recall)} / {_percent(one.precision)}")
        lines.append(f"| {name} | " + " | ".join(cells) + " |")
    lines += ["", "## Each case", ""]
    for case_name in dict.fromkeys(run.case.name for run in runs):
        case = next(run.case for run in runs if run.case.name == case_name)
        lines += [f"### {case.name}: {case.question!r}", "", f"Needed: {', '.join(sorted(case.needed)) or 'nothing'}.", ""]
        lines += ["| read | " + " | ".join(by_decider) + " |", "| --- |" + " --- |" * len(by_decider)]
        for key in case.candidates:
            cells = []
            for name, mine in by_decider.items():
                values = [run.probabilities[key] for run in mine if run.case.name == case_name and key in run.probabilities]
                cells.append(", ".join(f"{value:.2f}" for value in values) or "-")
            mark = " (needed)" if key in case.needed else " (optional)" if key in case.optional else ""
            lines.append(f"| {key}{mark} | " + " | ".join(cells) + " |")
        errors = [f"{run.decider}: {run.error}" for run in runs if run.case.name == case_name and run.error]
        if errors:
            lines += ["", *(f"- {one}" for one in errors)]
        lines.append("")
    return "\n".join(lines)


def write(runs: Sequence[Run], folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    page = folder / "prefill-deciders.md"
    page.write_text(as_markdown(runs))
    (folder / "prefill-deciders.json").write_text(
        json.dumps(
            [
                {
                    "decider": run.decider,
                    "model": run.model,
                    "case": run.case.name,
                    "probabilities": run.probabilities,
                    "seconds": run.seconds,
                    "error": run.error,
                    "cost": run.cost,
                }
                for run in runs
            ],
            indent=1,
        )
    )
    return page
