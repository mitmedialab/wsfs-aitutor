"""Deciders on the prefill's cases (`evals/prefill_cases.py`).

In CI: the cases are well formed, and the scoring says what it should of
deciders whose answers are known. With `EVAL_DECIDERS` (and their keys, in
`backend/.test.env`): every decider named, on every case, `EVAL_REPEATS`
times, written to `EVAL_REPORT_DIR` (default `evals-out`) as
`prefill-deciders.md`. Nothing is gated on a live run: it is for reading.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import pytest

from llms.deciders import DecisionError, Judgment, from_setting
from llms.tutor import prefill
from llms.tutor.evals import prefill_cases
from llms.tutor.evals.prefill_cases import Run, ask, load, score

CASES = load()


def test_every_case_needs_only_what_it_offers_and_names_are_unique():
    assert len({case.name for case in CASES}) == len(CASES) >= 12
    for case in CASES:
        assert case.needed <= set(case.candidates), case.name
        assert case.optional <= set(case.candidates), case.name
        assert not case.needed & case.optional, case.name
        assert len(case.candidates) <= prefill.MOST_CANDIDATES
        state, candidates, questions = case.ask()
        assert state["the student's latest message"] == case.question
        assert [one.read.key for one in candidates] == list(case.candidates), "every key reads back as itself"
        assert len(questions) == len(candidates)
    assert any(not case.needed for case in CASES), "some questions need nothing more"


class _Knows:
    """A decider that answers each case as `answer(case, key)` says."""

    def __init__(self, name: str, answer: Any, error: Exception | None = None) -> None:
        self.name = name
        self.answer = answer
        self.error = error
        self.case: Any = None

    async def judge(self, state: Any, questions: Any) -> Judgment:
        if self.error is not None:
            raise self.error
        case = next(one for one in CASES if one.question == state["the student's latest message"])
        keys = list(case.candidates)
        return Judgment(probabilities={q: self.answer(case, keys[int(q[1:])]) for q in questions}, model=self.name, cost=0.00001)


async def test_a_perfect_decider_scores_perfectly_and_one_that_sends_everything_is_caught():
    perfect = _Knows("perfect", lambda case, key: 0.9 if key in case.needed else 0.1)
    everything = _Knows("everything", lambda case, key: 1.0)
    failing = _Knows("failing", None, error=DecisionError("401: no key"))
    runs = [await ask(one, case) for one in (perfect, everything, failing) for case in CASES]

    mine = [run for run in runs if run.decider == "perfect"]
    assert score(mine, prefill.THRESHOLD) == prefill_cases.Score(recall=1.0, precision=1.0, exact=len(CASES), answered=len(CASES))
    loud = score([run for run in runs if run.decider == "everything"], prefill.THRESHOLD)
    assert loud.recall == 1.0 and loud.precision is not None and loud.precision < 0.75
    assert loud.exact == sum(1 for case in CASES if set(case.candidates) <= case.needed | case.optional)
    quiet = score([run for run in runs if run.decider == "failing"], prefill.THRESHOLD)
    assert (quiet.recall, quiet.precision, quiet.answered) == (0.0, None, 0)

    late = Run(decider="slow", case=CASES[0], probabilities={key: 1.0 for key in CASES[0].needed}, seconds=3.0)
    assert score([late], prefill.THRESHOLD, deadline=1.0).recall == 0.0, "late sends nothing"
    assert score([late], prefill.THRESHOLD).recall == 1.0

    page = prefill_cases.as_markdown(runs)
    assert "| perfect | " in page and "401: no key" in page and "## By threshold" in page


DECIDERS = [one.strip() for one in os.environ.get("EVAL_DECIDERS", "").split(";") if one.strip()]


@pytest.mark.skipif(not DECIDERS, reason="EVAL_DECIDERS (with keys) to run")
async def test_every_decider_on_every_case():
    repeats = int(os.environ.get("EVAL_REPEATS", "3"))
    runs = []
    for name in DECIDERS:
        decider = from_setting(name)
        assert decider is not None, name
        for _ in range(repeats):
            for case in CASES:
                runs.append(await ask(decider, case))
    page = prefill_cases.write(runs, Path(os.environ.get("EVAL_REPORT_DIR", "evals-out")))
    print(f"\nwritten: {page}")
