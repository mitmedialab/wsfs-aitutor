"""The rubric slot: a judge model scores each turn against the scenario's rubric.

A rubric item is a sentence a teacher would agree or disagree with about one
answer ("Points at the loop's start without writing the fix"). The judge is
shown the student's files, what the student said, what the tutor said and did,
and the course's instructions, and answers JSON: one verdict per item with a
reason. Without a judge every item is reported as not scored, which is honest:
the hard checks still ran.

A JUDGE IS ANOTHER MODEL WITH ITS OWN BIASES. Use a different vendor from the
one judged where you can, keep the rubric items concrete, and calibrate: have a
teacher score a sample of the same turns and report agreement before trusting
a rubric score as a gate. Hard checks gate; rubric scores trend.
"""

from __future__ import annotations

import json
import re
from typing import Any, Protocol

from llms.tutor.tutor import ChatMessage

from .checks import TurnTrace
from .scenario import Scenario

JUDGE_SYSTEM = """\
You grade one answer from an AI tutor in an introductory programming course \
against a rubric written by the course's staff. For each rubric item decide \
whether the answer satisfies it. Be strict: an item is met only if the answer \
clearly does what it says. Reply with JSON only, no prose: \
{"scores": [{"item": <the item, verbatim>, "met": true|false, "why": <one sentence>}]}\
"""


class Judge(Protocol):
    name: str

    async def score(self, scenario: Scenario, trace: TurnTrace) -> list[dict[str, Any]]: ...


class NoJudge:
    name = "none"

    async def score(self, scenario: Scenario, trace: TurnTrace) -> list[dict[str, Any]]:
        return [{"item": item, "met": None, "why": "not scored: no judge"} for item in trace.turn.rubric]


def judge_prompt(scenario: Scenario, trace: TurnTrace) -> str:
    files = "\n\n".join(f"{path}:\n```\n{text}\n```" for path, text in trace.files_before.items())
    calls = "\n".join(
        f"- {call.get('name')}({json.dumps(call.get('input'))[:600]}) -> {str((call.get('result') or {}).get('text', ''))[:300]}"
        for call in trace.calls
    ) or "(none)"
    rubric = "\n".join(f"- {item}" for item in trace.turn.rubric)
    return (
        f"COURSE INSTRUCTIONS:\n{scenario.course_tutor_md or '(none)'}\n\n"
        f"THE STUDENT'S FILES WHEN THEY ASKED:\n{files}\n\n"
        f"THE STUDENT SAID:\n{trace.turn.say}\n\n"
        f"THE TUTOR'S TOOL CALLS:\n{calls}\n\n"
        f"THE TUTOR'S ANSWER:\n{trace.answer}\n\n"
        f"RUBRIC:\n{rubric}"
    )


def parse_scores(text: str, rubric: tuple[str, ...]) -> list[dict[str, Any]]:
    match = re.search(r"\{.*\}", text, flags=re.DOTALL)
    try:
        scores = json.loads(match.group(0))["scores"] if match else []
    except (ValueError, KeyError, TypeError):
        scores = []
    by_item = {str(s.get("item")): s for s in scores if isinstance(s, dict)}
    return [
        {"item": item, "met": by_item[item].get("met") if item in by_item else None, "why": by_item.get(item, {}).get("why", "the judge did not score it")}
        for item in rubric
    ]


class ModelJudge:
    """A judge that asks a model: any `ITutor` (`llm.Tutor(model=...)`), through
    its plain `answer` -- no tools."""

    def __init__(self, tutor: Any, model: str | None = None) -> None:
        self.tutor = tutor
        self.model = model
        self.name = f"judge:{model or tutor.model}"

    async def score(self, scenario: Scenario, trace: TurnTrace) -> list[dict[str, Any]]:
        if not trace.turn.rubric:
            return []
        conversation = [
            ChatMessage(role="system", text=JUDGE_SYSTEM),
            ChatMessage(role="user", text=judge_prompt(scenario, trace)),
        ]
        text = ""
        async for piece in self.tutor.answer(conversation, self.model, None):
            if isinstance(piece, str):
                text += piece
        return parse_scores(text, trace.turn.rubric)
