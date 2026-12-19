"""What a question's prompt costs, question by question, over a long session.

Not a check: a measurement, run on demand (`EVAL_MEASURE=1`). The long-session
scenario's ten questions are asked three times over (thirty questions, so the
history window's drop at twenty-something shows), by a scripted tutor playing
them as current models do: one call a round, answers of about 1,200
characters (`Realistic`). Every round's prompt is measured by the `Meter`, in
characters and in tokens estimated as characters / 4.

Writes `tokens-<EVAL_LABEL>.md` beside the other reports.
"""

from __future__ import annotations

import os
from dataclasses import replace

import pytest

from conftest import TestClient, TestSession
from llms.tutor.evals.models import CHARS_PER_TOKEN, Realistic, ScriptedTutor
from llms.tutor.evals.runner import run_scenario
from llms.tutor.evals.scenario import SCENARIOS, load

from .scripted import REPORTS

pytestmark = pytest.mark.skipif(not os.environ.get("EVAL_MEASURE"), reason="a measurement: EVAL_MEASURE=1 to run")


async def test_prompt_size_question_by_question(test_session: TestSession, test_client: TestClient):
    base = load(SCENARIOS / "08_long_session.yaml")
    scenario = replace(base, turns=base.turns * 3, checks_all={})
    result = await run_scenario(scenario, lambda: ScriptedTutor(Realistic()), test_session, test_client)
    rows = ["| question | rounds | round 1 ~tokens | of which history | of which system+tools | last round ~tokens | all rounds ~tokens |", "| --- | --- | --- | --- | --- | --- | --- |"]
    totals = []
    for trace in result.turns:
        first, last = trace.rounds[0], trace.rounds[-1]
        total = sum(r.prompt_tokens_estimate for r in trace.rounds)
        totals.append(total)
        rows.append(
            f"| {trace.turn_index + 1} | {len(trace.rounds)} | {first.prompt_tokens_estimate:,} | {first.history // CHARS_PER_TOKEN:,} | "
            f"{(first.system + first.tools) // CHARS_PER_TOKEN:,} | {last.prompt_tokens_estimate:,} | {total:,} |"
        )
    rows.append(f"\nAll {len(totals)} questions: ~{sum(totals):,} prompt tokens sent (before any caching).")
    label = os.environ.get("EVAL_LABEL", "today")
    REPORTS.mkdir(parents=True, exist_ok=True)
    (REPORTS / f"tokens-{label}.md").write_text(f"# Prompt size, {label}\n\nTokens estimated as characters / 4.\n\n" + "\n".join(rows) + "\n")
    print("\n".join(rows))
    assert result.passed, result.failed()
