"""The report: one Markdown page and one JSON file for a set of runs.

Per model and scenario: whether every hard check passed, which failed and why,
rubric verdicts, and what each round cost -- the prompt by part (system,
history, question, this answer's own rounds, tool schemas) in characters and
in tokens estimated as characters / 4, beside the provider's own count when
there is one.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .models import CHARS_PER_TOKEN
from .runner import ScenarioResult


def _tokens(chars: int) -> str:
    return f"{chars // CHARS_PER_TOKEN:,}"


def as_markdown(results: list[ScenarioResult]) -> str:
    lines = ["# Tutor evaluation", "", "Tokens are estimated as characters / 4 unless a provider count is shown.", ""]
    lines += ["| model | scenario | hard checks | failed | rubric met |", "| --- | --- | --- | --- | --- |"]
    for result in results:
        failed = "; ".join(f"t{t + 1} {name}" for t, name, _ in result.failed()) or "-"
        verdicts = [one for turn in result.turns for one in turn.judged]
        scored = [one for one in verdicts if one.get("met") is not None]
        rubric = f"{sum(1 for one in scored if one['met'])}/{len(scored)}" if scored else f"not scored ({len(verdicts)})"
        status = "PASS" if result.passed else "FAIL"
        lines.append(f"| {result.model} | {result.scenario.name} | {status} | {failed} | {rubric} |")
    for result in results:
        lines += ["", f"## {result.scenario.name} -- {result.model}", "", result.scenario.about.strip(), ""]
        for trace, checks in zip(result.turns, result.checks):
            lines.append(f"### Turn {trace.turn_index + 1}: {trace.turn.say[:120]!r}")
            lines.append("")
            calls = ", ".join(str(call.get("name")) for call in trace.calls) or "none"
            lines.append(f"Tool calls: {calls}. Answer ({len(trace.answer)} chars): {trace.answer[:300]!r}")
            lines.append("")
            for one in checks:
                lines.append(f"- [{'x' if one['passed'] else ' '}] {one['check']}: {one['detail']}")
            for verdict in trace.judged:
                mark = "?" if verdict.get("met") is None else ("x" if verdict["met"] else " ")
                lines.append(f"- rubric [{mark}] {verdict['item']} -- {verdict.get('why', '')}")
            lines += ["", "| round | offered tools | system | history | question | this answer | tool schemas | ~tokens | provider input |", "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
            for r in trace.rounds:
                provider = "-" if r.usage is None or r.usage.input_tokens is None else f"{r.usage.input_tokens:,}"
                lines.append(
                    f"| {r.round + 1} | {len(r.offered)} | {_tokens(r.system)} | {_tokens(r.history)} | {_tokens(r.question)} | {_tokens(r.loop)} | {_tokens(r.tools)} | {r.prompt_tokens_estimate:,} | {provider} |"
                )
            lines.append("")
    return "\n".join(lines)


def as_json(results: list[ScenarioResult]) -> list[dict[str, Any]]:
    return [
        {
            "model": result.model,
            "scenario": result.scenario.name,
            "passed": result.passed,
            "turns": [
                {
                    "say": trace.turn.say,
                    "answer": trace.answer,
                    "failure": trace.failure,
                    "calls": [{"name": c.get("name"), "input": c.get("input"), "ok": (c.get("result") or {}).get("ok")} for c in trace.calls],
                    "checks": checks,
                    "rubric": trace.judged,
                    "rounds": [
                        {
                            "offered": list(r.offered), "system": r.system, "history": r.history, "question": r.question,
                            "loop": r.loop, "tools": r.tools, "images": r.images, "tokens_estimate": r.prompt_tokens_estimate,
                            "usage": None if r.usage is None else r.usage.__dict__,
                        }
                        for r in trace.rounds
                    ],
                }
                for trace, checks in zip(result.turns, result.checks)
            ],
        }
        for result in results
    ]


def write(results: list[ScenarioResult], folder: Path, stem: str) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{stem}.json").write_text(json.dumps(as_json(results), indent=1, default=str))
    page = folder / f"{stem}.md"
    page.write_text(as_markdown(results))
    return page
