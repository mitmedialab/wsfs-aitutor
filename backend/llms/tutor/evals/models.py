"""What answers in an evaluation, and the meter every round passes through.

Everything here is an `ITutor` with `converse` (`llms/tutor/tutor.py`,
`llms/tutor/llm.py`), so the route, the briefing, the tool loop, the server
tools and the tables are the real ones whichever answers:

  ScriptedTutor  plays a `Policy` round by round: the scenario's own script
                 (`ScriptPolicy`), or a bad tutor (`bad.py`). No keys, no
                 network, deterministic: what CI runs.
  live_tutor     the deployment's `llm.Tutor` for one model, with NO FALLBACK,
                 so an outage is a failed answer in the report rather than a
                 different model's answer scored under this one's name.
  Recorder       wraps any of them and keeps every round it yielded;
  Replayer       plays a recording back. A recording proves the harness and the
                 checks against a real model's real output without a key; it
                 does not re-ask the model, so after a prompt change, record
                 again.
  Meter          wraps whichever answers and writes down, for every round, what
                 the model was sent -- by part -- and what it did.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Protocol, Sequence

from llms.providers.base import Tool, ToolCall, openai_tool_call
from llms.tutor import llm
from llms.tutor.tutor import ChatMessage, ThinkingEffort, Usage

from .scenario import Scenario, Turn

CHARS_PER_TOKEN = 4
"""A rough conversion, stated wherever it is used: tokens are estimated as
characters / 4. Real counts come from the provider's usage, when there is one."""


# -- measuring a prompt ---------------------------------------------------------------


def _text_of(content: Any) -> tuple[int, int]:
    """Characters of text, and images, in a message's content."""
    if content is None:
        return 0, 0
    if isinstance(content, str):
        return len(content), 0
    chars = images = 0
    for part in content:
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text":
            chars += len(part.get("text") or "")
        elif part.get("type") in ("image_url", "image"):
            images += 1
    return chars, images


def message_chars(message: dict[str, Any]) -> tuple[int, int]:
    chars, images = _text_of(message.get("content"))
    for call in message.get("tool_calls") or []:
        function = call.get("function", {})
        chars += len(function.get("name") or "") + len(str(function.get("arguments") or ""))
    return chars, images


def tools_chars(tools: Sequence[Tool]) -> int:
    return len(json.dumps([{"name": t.name, "description": t.description, "input_schema": t.input_schema} for t in tools]))


@dataclass
class RoundRecord:
    """One call to the model: what it was sent, by part, and what it did."""

    turn: int
    round: int
    offered: tuple[str, ...]
    system: int
    history: int
    question: int
    loop: int
    tools: int
    images: int
    up_front: tuple[str, ...] = ()
    """Files the question carried whole, so the model saw them without a read."""
    text: str = ""
    calls: list[dict[str, Any]] = field(default_factory=list)
    usage: Usage | None = None

    @property
    def prompt_chars(self) -> int:
        return self.system + self.history + self.question + self.loop + self.tools

    @property
    def prompt_tokens_estimate(self) -> int:
        return self.prompt_chars // CHARS_PER_TOKEN


# -- what answers ---------------------------------------------------------------------


@dataclass
class Round:
    """What a policy does in one round: words, then calls. No calls ends the answer."""

    say: str = ""
    calls: list[tuple[str, dict[str, Any]]] = field(default_factory=list)


@dataclass
class RoundContext:
    scenario: Scenario
    turn_index: int
    turn: Turn
    round_index: int
    offered: frozenset[str]
    messages: list[dict[str, Any]]
    files: dict[str, str]
    """The student's files as they are now (the browser's copy)."""

    def results(self) -> list[str]:
        """The texts of the tool results this answer has had so far."""
        out: list[str] = []
        for message in self.messages:
            if message.get("role") == "tool":
                content = message.get("content")
                out.append(content if isinstance(content, str) else " ".join(p.get("text", "") for p in content or () if isinstance(p, dict)))
        return out


_UP_FRONT = re.compile(r"\[(?:The file|The document|Everything on the board) (.+?), as (?:read_file|read_document|read_board) gives it")

READS = {"read_file": "path", "read_document": "file_path", "read_board": "file_path"}
"""The reads whose answer can go with the question, and the input naming what they read."""


def up_front_files(messages: list[dict[str, Any]]) -> set[str]:
    """The files the question already carries whole: the prefill's
    (`prefill.rule_for_text`, a board or a document `screen.select_up_front`
    sends, and a decider's), headed as `screen._make_read` heads them."""
    question = next((m for m in reversed(messages) if m.get("role") == "user"), None)
    if question is None:
        return set()
    content = question.get("content")
    text = content if isinstance(content, str) else " ".join(p.get("text", "") for p in content or [] if isinstance(p, dict))
    return set(_UP_FRONT.findall(text))


class Policy(Protocol):
    name: str

    def round(self, context: RoundContext) -> Round: ...


class ScriptPolicy:
    """The scenario's own script for each turn: steps in order, a round being
    any words and calls up to the words that follow a call."""

    name = "scripted-good"

    def round(self, context: RoundContext) -> Round:
        rounds: list[Round] = []
        current = Round()
        for step in context.turn.script:
            if "say" in step:
                if current.calls:
                    rounds.append(current)
                    current = Round()
                current.say += str(step["say"])
            elif "call" in step:
                tool_input = dict(step.get("input") or {})
                named = READS.get(str(step["call"]))
                if named and set(tool_input) == {named} and tool_input[named] in up_front_files(context.messages):
                    continue  # as a model does: the question already carries it
                current.calls.append((str(step["call"]), tool_input))
        rounds.append(current)
        return rounds[context.round_index] if context.round_index < len(rounds) else Round()


class Realistic:
    """A policy's script, played the way current models play it: ONE CALL A
    ROUND, and answers padded to `answer_chars` (Sonnet's measured 280-350
    tokens is about 1,200 characters; see `MOST_TOKENS` in `llm.py`). For
    measuring what prompts really grow to; it changes no check's verdict."""

    def __init__(self, inner: Policy | None = None, answer_chars: int = 1_200) -> None:
        self.inner = inner or ScriptPolicy()
        self.answer_chars = answer_chars
        self.name = f"realistic({self.inner.name})"

    def round(self, context: RoundContext) -> Round:
        steps: list[Round] = []
        index = 0
        while True:
            plan = self.inner.round(RoundContext(**{**context.__dict__, "round_index": index}))
            if not plan.calls:
                steps.append(Round(say=self._pad(plan.say)))
                break
            steps.extend(Round(calls=[call]) for call in plan.calls)
            index += 1
        return steps[context.round_index] if context.round_index < len(steps) else Round()

    def _pad(self, text: str) -> str:
        filler = " To check your understanding, explain it back to yourself in your own words, then try it."
        while len(text) < self.answer_chars:
            text += filler
        return text[: max(len(text), self.answer_chars)]


class ScriptedTutor:
    """An `ITutor` that plays a `Policy`. `bind` tells it the scenario, the
    turn and the browser's files before each question."""

    is_configured = True

    def __init__(self, policy: Policy, model: str = "scripted") -> None:
        self.policy = policy
        self._model = model
        self._calls = 0
        self._round = 0
        self._context: tuple[Scenario, int, Turn, dict[str, str]] | None = None

    def bind(self, scenario: Scenario, turn_index: int, turn: Turn, files: dict[str, str]) -> None:
        self._context = (scenario, turn_index, turn, files)

    @property
    def model(self) -> str:
        return self._model

    @property
    def offered_models(self) -> Sequence[str]:
        return (self._model,)

    def list_thinking_levels(self, model: str | None = None) -> Sequence[ThinkingEffort]:
        return ()

    def find_default_level(self, model: str | None = None) -> ThinkingEffort | None:
        return None

    def find_nearest_level(self, model: str | None, level: ThinkingEffort) -> ThinkingEffort:
        return level

    def messages(self, conversation: Sequence[ChatMessage]) -> list[Any]:
        return llm._messages(conversation)  # pyright: ignore[reportPrivateUsage]

    async def answer(self, conversation, model=None, thinking_level=None):  # pragma: no cover - tools always on
        yield "(scripted tutors answer with tools)"

    async def converse(
        self, messages: list[Any], tools: Sequence[Tool], model: str | None = None, thinking_level: Any = None,
        tool_choice: str = "auto",
    ) -> AsyncIterator[Any]:
        assert self._context is not None, "bind() before asking"
        scenario, turn_index, turn, files = self._context
        self._round = 0 if messages[-1].get("role") == "user" else self._round + 1
        offered = frozenset(tool.name for tool in tools)
        plan = self.policy.round(
            RoundContext(scenario, turn_index, turn, self._round, offered, messages, files)
        )
        calls = [] if not tools or tool_choice == "none" else plan.calls
        if plan.say:
            yield plan.say
        made: list[ToolCall] = []
        for name, tool_input in calls:
            self._calls += 1
            call = ToolCall(id=f"call_{self._calls}", name=name, input=tool_input)
            made.append(call)
            yield call
        if tools:
            turn_dict: dict[str, Any] = {"role": "assistant", "content": plan.say}
            if made:
                turn_dict["tool_calls"] = [openai_tool_call(call) for call in made]
            yield turn_dict
        prompt = sum(message_chars(one)[0] for one in messages) + tools_chars(tools)
        yield Usage(
            input_tokens=prompt // CHARS_PER_TOKEN,
            output_tokens=len(plan.say) // CHARS_PER_TOKEN,
            cache_read_tokens=None,
            cache_write_tokens=None,
        )


def live_tutor(model: str) -> Any:
    """The deployment's tutor for `model`, with no fallback model."""
    return llm.Tutor(model=model, fallback=None)


# -- the meter --------------------------------------------------------------------------


class Meter:
    """Wraps whatever answers; every round's prompt is measured and every
    round's output kept (`rounds`). Everything else is the wrapped tutor's."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.rounds: list[RoundRecord] = []
        self.turn = 0
        self._question_at = 0
        self._round = 0

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    @property
    def model(self) -> str:
        return self.inner.model

    # THE REST OF `ITutor`, spelled out rather than left to `__getattr__`, so
    # a Meter is a tutor to the type checker as well as at run time
    # (`tutoring.Generations` takes one).

    @property
    def offered_models(self) -> Sequence[str]:
        return self.inner.offered_models

    def list_thinking_levels(self, model: str | None = None) -> Sequence[ThinkingEffort]:
        return self.inner.list_thinking_levels(model)

    def find_default_level(self, model: str | None = None) -> ThinkingEffort | None:
        return self.inner.find_default_level(model)

    def find_nearest_level(self, model: str | None, level: ThinkingEffort) -> ThinkingEffort:
        return self.inner.find_nearest_level(model, level)

    def answer(
        self,
        conversation: Sequence[ChatMessage],
        model: str | None = None,
        thinking_level: ThinkingEffort | None = None,
    ) -> AsyncIterator[str | Usage]:
        return self.inner.answer(conversation, model, thinking_level)

    def messages(self, conversation: Sequence[ChatMessage]) -> list[Any]:
        return self.inner.messages(conversation)

    async def converse(self, messages: list[Any], tools: Sequence[Tool], model=None, thinking_level=None, **choice: Any):
        if messages[-1].get("role") == "user":
            self._question_at = len(messages) - 1
            self._round = 0
        else:
            self._round += 1
        system = sum(message_chars(m)[0] for m in messages if m.get("role") in ("system", "developer"))
        first_other = next((i for i, m in enumerate(messages) if m.get("role") not in ("system", "developer")), len(messages))
        history = sum(message_chars(m)[0] for m in messages[first_other : self._question_at])
        question, images = message_chars(messages[self._question_at])
        loop = 0
        for m in messages[self._question_at + 1 :]:
            chars, pictures = message_chars(m)
            loop += chars
            images += pictures
        record = RoundRecord(
            turn=self.turn,
            round=self._round,
            offered=() if choice.get("tool_choice") == "none" else tuple(tool.name for tool in tools),
            system=system,
            history=history,
            question=question,
            loop=loop,
            tools=tools_chars(tools),
            images=images,
            up_front=tuple(sorted(up_front_files(messages))),
        )
        self.rounds.append(record)
        async for piece in self.inner.converse(messages, tools, model, thinking_level, **choice):
            if isinstance(piece, str):
                record.text += piece
            elif isinstance(piece, ToolCall):
                record.calls.append({"id": piece.id, "name": piece.name, "input": piece.input})
            elif isinstance(piece, Usage):
                record.usage = piece
            yield piece


# -- recording and replaying a real model ------------------------------------------------


def _encode(piece: Any) -> dict[str, Any]:
    if isinstance(piece, str):
        return {"text": piece}
    if isinstance(piece, ToolCall):
        return {"call": {"id": piece.id, "name": piece.name, "input": piece.input}}
    if isinstance(piece, Usage):
        return {"usage": [piece.input_tokens, piece.output_tokens, piece.cache_read_tokens, piece.cache_write_tokens]}
    return {"turn": piece}


def _decode(item: dict[str, Any]) -> Any:
    if "text" in item:
        return item["text"]
    if "call" in item:
        return ToolCall(**item["call"])
    if "usage" in item:
        return Usage(*item["usage"])
    return item["turn"]


class Recorder:
    """Wraps a tutor and keeps what every round yielded, for `save`."""

    def __init__(self, inner: Any) -> None:
        self.inner = inner
        self.cassette: list[list[dict[str, Any]]] = []

    def __getattr__(self, name: str) -> Any:
        return getattr(self.inner, name)

    async def converse(self, messages, tools, model=None, thinking_level=None, **choice):
        kept: list[dict[str, Any]] = []
        self.cassette.append(kept)
        async for piece in self.inner.converse(messages, tools, model, thinking_level, **choice):
            kept.append(_encode(piece))
            yield piece

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"model": self.inner.model, "rounds": self.cassette}, indent=1))


class Replayer(ScriptedTutor):
    """Plays a `Recorder`'s cassette back, round by round, as the model it recorded."""

    def __init__(self, path: Path) -> None:
        data = json.loads(path.read_text())
        super().__init__(policy=ScriptPolicy(), model=data["model"])
        self._rounds = list(data["rounds"])

    async def converse(self, messages, tools, model=None, thinking_level=None, tool_choice: str = "auto"):
        if not self._rounds:
            yield "(the recording ran out: record again)"
            return
        for item in self._rounds.pop(0):
            yield _decode(item)
