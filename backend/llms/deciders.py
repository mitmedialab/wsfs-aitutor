"""Yes-or-no questions about a state, each answered with a probability.

A DECIDER IS NOT A TUTOR. It writes nothing anybody reads. It is asked
questions about what it is shown (`state`), and it answers each with the
probability that the answer is yes. The tutor's prefill (`llms/tutor/prefill.py`)
asks one, before the tutor answers: "will the tutor need to see this to
answer well?", once for each thing it could send with the question.

TWO KINDS, ONE INTERFACE (`Decider.judge`):

  DecisionsDecider  A decision model: TypeSafe's Jev, or another that
                    OpenRouter's Decisions API serves. It is built for
                    exactly this: typed questions in, calibrated
                    probabilities out, in a few hundred milliseconds, and
                    every question is judged on its own. Each question goes
                    as a `noul` (TypeSafe's word for a yes/no question).
  ChatDecider       Any chat model the providers serve (`llms.providers`),
                    asked for the same probabilities as JSON, thinking as
                    little as it can. Slower, uncalibrated: there to compare
                    against, and for a deployment with no decision model's key.

`from_setting` reads the deployment's choice (`TUTOR_PREFILL_MODEL`; unset,
`DEFAULT` whenever `OPENROUTER_API_KEY` is, `deployed.py`):

  (empty), off   no decider: the prefill's rule alone.
  jev            Jev, pinned (`JEV`, `JEV_ON_OPENROUTER`): from TypeSafe when
                 `TYPESAFE_API_KEY` is set, else through OpenRouter with
                 `OPENROUTER_API_KEY`. UNTESTED FROM TYPESAFE ITSELF: only
                 through OpenRouter has it been asked for real (2026-12-22).
  jev:<model>    a Jev of TypeSafe's naming (`jev-latest`), from TypeSafe.
                 Untested likewise.
  decisions:<m>  any model OpenRouter's Decisions API serves, by its id
                 (`decisions:cloudflare/clef-flash`).
  anything else  a chat model's id (`claude-haiku-5-5`), as `llm.py` names them.

Several, separated by commas, are asked at once (`Several`): each answers
every question, and a question's probability is the highest any of them
gave. That is for comparing them against each other in the same requests.
One is what a deployment runs.

THE CALLER KEEPS THE CLOCK. Nothing here waits for a deadline: the prefill
cancels a judgment that is late (`asyncio.wait_for`). The HTTP timeout here
is only a backstop, so nothing is left running if a caller forgets.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import time
from dataclasses import dataclass, field
from typing import Any, Mapping, Protocol, Sequence

import httpx

from llms.providers.anthropic import AnthropicProvider
from llms.providers.base import ModelMetadata, Provider
from llms.providers.google import GoogleProvider
from llms.providers.openai import OpenAIProvider
from llms.providers.openrouter import OpenRouterProvider

TYPESAFE_URL = "https://api.typesafe.ai/v1/systemone"
"""TypeSafe's own endpoint for Jev (docs.typesafe.ai, Quick Start)."""

OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/v1/decisions"
"""OpenRouter's Decisions API: the same body and answers as TypeSafe's, for
Jev and for the other decision models it serves."""

DEFAULT = "decisions:cloudflare/clef-flash"
"""The decider a deployment with `OPENROUTER_API_KEY` and no
`TUTOR_PREFILL_MODEL` runs: OpenRouter's Decisions API, serving Cloudflare's
Clef Flash. Chosen on the prefill's labelled cases (`evals/prefill_cases.yaml`,
three times each, 2026-12-22): every read right, 48 of 48, at a median of
262 ms (432 ms at p95, inside the one-second deadline) and $0.000015 a
question. Jev, through OpenRouter, had 92% recall and precision at the same
threshold, and was faster (137 ms)."""

OPENROUTER_DATA_POLICY = {"data_collection": "deny", "zdr": True}
"""Asked of OpenRouter with every decision (its provider preferences): only
providers that neither keep nor train on what they are sent. A decider is
shown the student's question and the last lines of their conversation. The
Decisions API accepts it; whether it routes by it, its answer does not say,
so THIRD_PARTY.md says so too."""

JEV = "jev-1.14.0"
"""The Jev that `jev` asks TypeSafe for. PINNED, not `jev-latest`: TypeSafe
says a release can move the probabilities, and the prefill's threshold was
set against one."""

JEV_ON_OPENROUTER = "typesafe/jev-1.14"
"""The same Jev, as OpenRouter names it."""

BACKSTOP_SECONDS = 10.0
"""The longest any request here may take. The prefill's deadline is far
shorter (a second); this only stops a request nobody is waiting for."""


@dataclass(frozen=True)
class Question:
    """A yes-or-no question, put so that yes is the high probability."""

    instructions: str
    true: str | None = None
    """What counts as yes, when the line between yes and no needs saying."""
    false: str | None = None
    """What counts as no."""


@dataclass(frozen=True)
class Judgment:
    """What a decider answered."""

    probabilities: Mapping[str, float]
    """Each question's probability of yes, by its key. A question the model
    refused, or left out, is not here: not answered, which is not no."""
    model: str
    """Who answered, as they named themselves."""
    seconds: float = 0.0
    """How long it took, as measured here."""
    cost: float | None = None
    """What the provider says it cost, in dollars, when it says."""


class DecisionError(Exception):
    """A decider could not answer: no key, a refused request, an answer that
    was not what was asked for."""


class Decider(Protocol):
    """Answers yes-or-no questions about a state."""

    @property
    def name(self) -> str:
        """What the setting called it: `jev`, `claude-haiku-5-5`."""
        ...

    async def judge(self, state: Mapping[str, Any], questions: Mapping[str, Question]) -> Judgment:
        """Every question's probability of yes, given `state`. Raises
        `DecisionError` when it cannot answer."""
        ...


# -- decision models ---------------------------------------------------------------


def _noul(question: Question) -> dict[str, Any]:
    """A question as the Decisions API takes a yes/no one."""
    body: dict[str, Any] = {"type": "noul", "instructions": question.instructions}
    if question.true is not None or question.false is not None:
        body["criteria"] = {
            **({"true": question.true} if question.true is not None else {}),
            **({"false": question.false} if question.false is not None else {}),
        }
    return body


def _error_message(response: httpx.Response) -> str:
    """What a refused request said, as briefly as it said it: OpenRouter's
    `{"error": {"message": ...}}` or TypeSafe's `{"detail": {"message": ...}}`."""
    try:
        body = response.json()
    except ValueError:
        return response.text[:300]
    error = body.get("error") or body.get("detail") if isinstance(body, dict) else None
    if isinstance(error, dict):
        return str(error.get("message") or error)[:300]
    return str(error or response.text)[:300]


@dataclass
class DecisionsDecider:
    """A decision model behind TypeSafe's endpoint or OpenRouter's, which
    take the same body: `model`, `state`, and `questions` by key.

    Each question goes as a `noul`, and comes back as one probability. A
    `refusal`, a missing key or an answer of another type is left out of
    the judgment (not answered), as the Decisions docs advise."""

    name: str
    model: str
    url: str
    key: str
    client: httpx.AsyncClient | None = None
    """Shared across requests; made on first use when not given (tests give
    one with a mock transport)."""

    async def judge(self, state: Mapping[str, Any], questions: Mapping[str, Question]) -> Judgment:
        if not questions:
            return Judgment(probabilities={}, model=self.model)
        if self.client is None:
            self.client = httpx.AsyncClient(timeout=BACKSTOP_SECONDS)
        body = {
            "model": self.model,
            "state": dict(state),
            "questions": {key: _noul(question) for key, question in questions.items()},
            **({"provider": OPENROUTER_DATA_POLICY} if self.url == OPENROUTER_DECISIONS_URL else {}),
        }
        started = time.monotonic()
        try:
            response = await self.client.post(
                self.url,
                json=body,
                headers={"Authorization": f"Bearer {self.key}"},
            )
        except httpx.HTTPError as reason:
            raise DecisionError(f"{self.name}: {type(reason).__name__}: {reason}") from reason
        seconds = time.monotonic() - started
        if response.status_code != 200:
            raise DecisionError(f"{self.name}: {response.status_code}: {_error_message(response)}")
        try:
            answer = response.json()
        except ValueError as reason:
            raise DecisionError(f"{self.name}: the answer is not JSON") from reason
        answers = answer.get("answers") if isinstance(answer, dict) else None
        if not isinstance(answers, dict):
            raise DecisionError(f"{self.name}: no answers in {str(answer)[:200]}")
        probabilities: dict[str, float] = {}
        for key in questions:
            one = answers.get(key)
            if isinstance(one, dict) and one.get("type") == "noul" and isinstance(one.get("noul"), (int, float)):
                probabilities[key] = min(1.0, max(0.0, float(one["noul"])))
        usage: Any = answer.get("usage")
        cost = usage.get("cost") if isinstance(usage, dict) else None
        return Judgment(
            probabilities=probabilities,
            model=str(answer.get("model") or self.model),
            seconds=seconds,
            cost=float(cost) if isinstance(cost, (int, float)) else None,
        )


# -- chat models -------------------------------------------------------------------

CHAT_SYSTEM = """\
You judge yes-or-no questions about a situation, for a program that acts on \
your answers at once. You are shown the situation as JSON, then the questions, \
each with a key. Answer each with the probability, from 0 to 1, that its \
answer is yes. Reply with one JSON object and nothing else: each question's \
key, to its probability. Example: {"q0": 0.9, "q1": 0.05}\
"""

CHAT_MOST_TOKENS = 400
"""Enough for a probability for every question the prefill asks (at most
`prefill.MOST_CANDIDATES`), and no runaway."""


def _quick(model: str) -> tuple[ModelMetadata, ...]:
    """How to ask `model` to answer at once: thinking off, or as little as
    its API allows, and a small cap. The setting a model's family takes,
    from its id's prefix, as `llm.OFFERS` sets its levels."""
    if model.startswith(AnthropicProvider.PREFIXES):
        return (AnthropicProvider.ModelMetadata(thinking=False, max_tokens=CHAT_MOST_TOKENS),)
    if model.startswith(GoogleProvider.PREFIXES):
        return (GoogleProvider.ModelMetadata(thinking_level="minimal", max_output_tokens=CHAT_MOST_TOKENS),)
    if model.startswith(OpenAIProvider.PREFIXES):
        return (OpenAIProvider.ModelMetadata(reasoning_effort="none", max_completion_tokens=CHAT_MOST_TOKENS),)
    return (OpenRouterProvider.ModelMetadata(reasoning_enabled=False, max_tokens=CHAT_MOST_TOKENS),)


def _first_object(text: str) -> dict[str, Any]:
    """The JSON object in a model's reply, fenced or not."""
    match = re.search(r"\{.*\}", text, re.DOTALL)
    if match is None:
        raise DecisionError(f"no JSON object in the reply: {text[:200]}")
    try:
        value = json.loads(match.group(0))
    except ValueError as reason:
        raise DecisionError(f"the reply's JSON does not parse: {text[:200]}") from reason
    if not isinstance(value, dict):
        raise DecisionError(f"the reply is not a JSON object: {text[:200]}")
    return value


@dataclass
class ChatDecider:
    """A chat model, asked for each question's probability as JSON.

    UNCALIBRATED: a chat model's 0.7 is not a decision model's. The prefill's
    threshold was not set for it, and its answers are worth comparing before
    they are worth trusting."""

    name: str
    model: str
    providers: Sequence[Provider]

    async def judge(self, state: Mapping[str, Any], questions: Mapping[str, Question]) -> Judgment:
        if not questions:
            return Judgment(probabilities={}, model=self.model)
        asked = {
            key: question.instructions
            + (f" Yes: {question.true}" if question.true else "")
            + (f" No: {question.false}" if question.false else "")
            for key, question in questions.items()
        }
        request = Provider.TextStream.Request(
            model=self.model,
            messages=[
                {"role": "system", "content": CHAT_SYSTEM},
                {
                    "role": "user",
                    "content": "The situation:\n"
                    + json.dumps(state, ensure_ascii=False, indent=1)
                    + "\n\nThe questions:\n"
                    + json.dumps(asked, ensure_ascii=False, indent=1),
                },
            ],
            model_metadata=list(_quick(self.model)),
        )
        started = time.monotonic()
        try:
            stream = await Provider.TextStream.Select(request, *self.providers)
        except ValueError as reason:
            raise DecisionError(f"{self.name}: {reason}") from reason
        text = ""
        async for event in stream:
            if event.type == "chunk":
                text = event.payload.accumulated_text
            elif event.type == "error":
                raise DecisionError(f"{self.name}: {type(event.payload).__name__}: {event.payload}")
        seconds = time.monotonic() - started
        reply = _first_object(text)
        probabilities = {
            key: min(1.0, max(0.0, float(reply[key])))
            for key in questions
            if isinstance(reply.get(key), (int, float)) and not isinstance(reply.get(key), bool)
        }
        return Judgment(probabilities=probabilities, model=self.model, seconds=seconds)


# -- several at once -----------------------------------------------------------------


@dataclass
class Several:
    """Several deciders asked the same questions at once. A question's
    probability is the highest any gave; each one's own answers are kept
    (`last`), to compare them. One that fails is left out; all failing fails."""

    deciders: Sequence[Decider]
    last: dict[str, Judgment | str] = field(default_factory=dict)
    """What each answered last time, by name: its judgment, or why it gave none."""

    @property
    def name(self) -> str:
        return ",".join(one.name for one in self.deciders)

    async def judge(self, state: Mapping[str, Any], questions: Mapping[str, Question]) -> Judgment:
        started = time.monotonic()
        results = await asyncio.gather(
            *(one.judge(state, questions) for one in self.deciders), return_exceptions=True
        )
        self.last = {
            one.name: result if isinstance(result, Judgment) else f"{type(result).__name__}: {result}"
            for one, result in zip(self.deciders, results)
        }
        judgments = [result for result in results if isinstance(result, Judgment)]
        if not judgments:
            raise DecisionError("; ".join(str(result) for result in results))
        probabilities: dict[str, float] = {}
        for judgment in judgments:
            for key, probability in judgment.probabilities.items():
                probabilities[key] = max(probability, probabilities.get(key, 0.0))
        return Judgment(
            probabilities=probabilities,
            model=",".join(judgment.model for judgment in judgments),
            seconds=time.monotonic() - started,
            cost=sum(judgment.cost for judgment in judgments if judgment.cost is not None) or None,
        )


# -- what the deployment chose -----------------------------------------------------


def _one(setting: str, providers: Sequence[Provider], environ: Mapping[str, str]) -> Decider:
    """One decider, by the name `from_setting` documents."""
    typesafe_key = environ.get("TYPESAFE_API_KEY", "")
    openrouter_key = environ.get("OPENROUTER_API_KEY", "")
    if setting == "jev":
        if typesafe_key:
            return DecisionsDecider(name=setting, model=JEV, url=TYPESAFE_URL, key=typesafe_key)
        if openrouter_key:
            return DecisionsDecider(name=setting, model=JEV_ON_OPENROUTER, url=OPENROUTER_DECISIONS_URL, key=openrouter_key)
        raise DecisionError("jev needs TYPESAFE_API_KEY, or OPENROUTER_API_KEY")
    if setting.startswith("jev:"):
        if not typesafe_key:
            raise DecisionError(f"{setting} needs TYPESAFE_API_KEY")
        return DecisionsDecider(name=setting, model=setting.removeprefix("jev:"), url=TYPESAFE_URL, key=typesafe_key)
    if setting.startswith("decisions:"):
        if not openrouter_key:
            raise DecisionError(f"{setting} needs OPENROUTER_API_KEY")
        return DecisionsDecider(
            name=setting, model=setting.removeprefix("decisions:"), url=OPENROUTER_DECISIONS_URL, key=openrouter_key
        )
    if not any(provider.serves(setting) for provider in providers):
        raise DecisionError(f"no provider with a key serves {setting}")
    return ChatDecider(name=setting, model=setting, providers=providers)


def from_setting(
    setting: str,
    providers: Sequence[Provider] | None = None,
    environ: Mapping[str, str] | None = None,
) -> Decider | None:
    """The decider `setting` names (see the module's docstring), or None for
    none. Raises `DecisionError` for one that cannot be asked: a name nobody
    serves, or a key that is not set. Better the deployment says so when it
    starts than every question quietly going without."""
    names = [name.strip() for name in setting.split(",") if name.strip()]
    if not names or names == ["off"]:
        return None
    serving = (
        tuple(providers)
        if providers is not None
        else (AnthropicProvider(), GoogleProvider(), OpenAIProvider(), OpenRouterProvider())
    )
    deciders = [_one(name, serving, os.environ if environ is None else environ) for name in names]
    return deciders[0] if len(deciders) == 1 else Several(deciders)
