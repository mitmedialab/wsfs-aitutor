"""How an answer is produced, kept and written down: `Generations` and the
`Generation` it runs, behind the routes that ask and hear.

No model and no database: the tutor says what each test scripts (or a fake
provider's stream does), the clocks move when the script says so, and `record`
keeps the `AnswerRecord` it is handed.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, AsyncIterator, Sequence
from uuid import uuid4

import pytest

from llms.providers import anthropic
from llms.providers.__tests__ import anthropic_tools
from llms.providers.__tests__.fakes import Vendor, install
from llms.providers.anthropic import AnthropicProvider
from llms.providers.base import Tool, ToolCall
from llms.tutor import mounts
from llms.tutor.rounds import CLOSE_AFTER_NOTES, FINISH_IN_WORDS, MOST_TOOL_ROUNDS, NOTE_TOOLS, NOTHING_SAID_YET
from llms.tutor.limits import Limits
from llms.tutor.llm import Tutor
from llms.tutor.generation import AnswerRecord
from llms.tutor.generations import LIFETIME_AFTER_END, Generations, name_conversation
from llms.tutor.tutor import ChatMessage, ITutor, ThinkingEffort, Usage

ASKED = [ChatMessage(role="user", text="Why does this loop never end?")]


@dataclass
class Tick:
    """In a script: this many seconds pass before the next piece."""

    seconds: float


class _Clock:
    """A monotonic clock that moves only when a script says so."""

    def __init__(self) -> None:
        self.at = 0.0

    def __call__(self) -> float:
        return self.at


class _Wall:
    """A wall clock that moves only when a test says so."""

    def __init__(self) -> None:
        self.at = datetime(2026, 1, 5, 9, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        return self.at


class _Scripted:
    """A tutor that answers with its script, whatever it is asked.

    A script is strings and `Usage` to say, `Tick`s to let time pass, and
    an exception to fail with. `converse` (the tool loop) asks `round` for
    each round's script, given the tools offered.
    """

    model = "default-model"

    def __init__(self, *script: Any, clock: _Clock | None = None, rounds: Any = None) -> None:
        self.script = script
        self.clock = clock or _Clock()
        self.rounds = rounds
        self.conversations: list[tuple[list[Any], Sequence[Any]]] = []
        self.choices: list[str] = []

    offered_models: Sequence[str] = ("default-model", "other-model")

    def list_thinking_levels(self, model: str | None = None) -> Sequence[ThinkingEffort]:
        return ()

    def find_default_level(self, model: str | None = None) -> ThinkingEffort | None:
        return "low" if model == "other-model" else "default"

    def find_nearest_level(self, model: str | None, level: ThinkingEffort) -> ThinkingEffort:
        return level

    def messages(self, conversation: Sequence[ChatMessage]) -> list[Any]:
        return [{"role": one.role, "content": one.text} for one in conversation]

    async def _said(self, script: Sequence[Any]) -> AsyncIterator[Any]:
        for piece in script:
            if isinstance(piece, Tick):
                self.clock.at += piece.seconds
            elif isinstance(piece, Exception):
                raise piece
            else:
                yield piece

    def answer(self, conversation: Sequence[ChatMessage], model: str | None = None, thinking_level: Any = None) -> AsyncIterator[Any]:
        return self._said(self.script)

    def converse(self, messages: list[Any], tools: Sequence[Any], model: Any, thinking_level: Any, tool_choice: str = "auto", session: str | None = None) -> AsyncIterator[Any]:
        self.conversations.append((list(messages), tools))
        self.choices.append(tool_choice)
        # A model told to call nothing answers as one offered nothing.
        return self._said(self.rounds(tools if tool_choice == "auto" else ()))


class _Recorded:
    """`record`, keeping what it was handed."""

    def __init__(self) -> None:
        self.answer_record: asyncio.Future[AnswerRecord] = asyncio.get_running_loop().create_future()

    async def __call__(self, result: AnswerRecord) -> None:
        self.answer_record.set_result(result)

    async def wait(self) -> AnswerRecord:
        return await asyncio.wait_for(self.answer_record, 5)


async def _heard(generations: Generations, token: str) -> list[Any]:
    generation = generations.claim(token)
    assert generation is not None
    return [piece async for piece in generation.follow()]


# -- one answer ------------------------------------------------------------------------


async def test_a_listener_who_attaches_after_the_end_still_hears_all_of_it():
    """The answer is kept, not queued. The request that asks returns before
    anybody listens, so attaching late is the ordinary case, and a second
    listener hears the same."""
    generations, recorder = Generations(_Scripted("It ", "never ", "ends."), now=_Wall()), _Recorded()
    token = generations.start(ASKED, recorder)
    await recorder.wait()

    assert await _heard(generations, token) == ["It ", "never ", "ends."]
    assert await _heard(generations, token) == ["It ", "never ", "ends."]


async def test_a_token_names_its_answer_until_the_answer_is_old():
    """Not single-use: a page that reloaded mid-answer picks it up again. Kept
    for `LIFETIME_AFTER_END` after it ends; forgotten when the next answer
    starts after that."""
    wall = _Wall()
    generations, recorder = Generations(_Scripted("Hi."), now=wall), _Recorded()
    token = generations.start(ASKED, recorder)
    await recorder.wait()
    assert generations.claim(token) is not None
    assert generations.claim(token) is generations.claim(token)

    wall.at += LIFETIME_AFTER_END - timedelta(seconds=1)
    generations.start(ASKED, _Recorded())
    assert generations.claim(token) is not None

    wall.at += timedelta(seconds=2)
    generations.start(ASKED, _Recorded())
    assert generations.claim(token) is None


async def test_time_to_first_character_is_counted_from_the_first_that_says_something():
    """Providers open a stream with empty frames. Counted from those, the
    time would say when the connection opened, not when the answer began."""
    clock = _Clock()
    tutor = _Scripted(Tick(1), "", Tick(2), "Hi", Tick(4), "!", clock=clock)
    generations, recorder = Generations(tutor, now=_Wall(), clock=clock), _Recorded()
    generations.start(ASKED, recorder)

    result = await recorder.wait()
    assert (result.first_ms, result.total_ms) == (3000, 7000)


async def test_a_failed_answer_is_recorded_with_the_model_and_level_it_was_asked_for():
    """Resolved when asked, not read off the tutor afterwards: the tutor's own
    `model` is only the default. A failed turn is the one a comparison most
    wants to tell apart."""
    tutor = _Scripted("Partly", RuntimeError("overloaded"))
    generations, recorder = Generations(tutor, now=_Wall()), _Recorded()
    generations.start(ASKED, recorder, model="other-model")

    result = await recorder.wait()
    assert (result.text, result.failure) == ("Partly", "overloaded")
    assert (result.model, result.thinking_level) == ("other-model", "low")


async def test_a_failed_answer_is_in_the_log_with_its_reason_and_not_the_question(caplog: pytest.LogCaptureFixture):
    """An expired key fails every student's question, and the log is where
    whoever runs the app looks."""
    generations, recorder = Generations(_Scripted(RuntimeError("invalid x-api-key")), now=_Wall()), _Recorded()
    generations.start(ASKED, recorder)
    _ = await recorder.wait()

    assert "invalid x-api-key" in caplog.text
    assert ASKED[0].text not in caplog.text


# -- an answer that uses tools ---------------------------------------------------------

DRAW = ToolCall(id="c1", name="draw", input={"shape": "circle"})
NOTE_TAKING = [tool for tool in mounts.TOOLS if tool.name in NOTE_TOOLS]
DRAWING = Tool(name="draw", description="Draw a shape.", input_schema={"type": "object", "properties": {}})
"""The one tool offered: only an offered tool is carried out."""


def _always_a_call(tools: Sequence[Any]) -> list[Any]:
    """Calls a tool whenever one is offered; answers in words when none is."""
    return [DRAW, Usage(10, 1, None, None)] if tools else ["In words.", Usage(10, 1, None, None)]


async def _with_tools(tutor: ITutor, server: dict[str, Any], limits: Limits = Limits()) -> AnswerRecord:
    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations, recorder = Generations(tutor, now=_Wall(), limits=limits), _Recorded()
    generations.start_with_tools(ASKED, recorder, None, None, [DRAWING, *NOTE_TAKING], server, pictures)
    return await recorder.wait()


async def test_a_conversation_that_cannot_be_put_to_the_model_ends_the_answer(monkeypatch: pytest.MonkeyPatch):
    """It ended nothing: the page waited, and the person had one answer fewer
    of the two they may have at once until the server started again."""
    tutor = _Scripted(rounds=_always_a_call)

    def messages(_: Sequence[ChatMessage]) -> list[Any]:
        raise ValueError("a picture it can't read")

    monkeypatch.setattr(tutor, "messages", messages)
    result = await _with_tools(tutor, {})
    assert (result.text, result.failure) == ("", "a picture it can't read")


async def test_the_last_round_is_told_to_end_in_words():
    """A bound on cost, and on a tutor stuck redrawing the same graph. The
    tools are still declared on the last round -- the history holds calls,
    which Anthropic refuses without tools, and the tools begin the cached
    prefix -- but the model is told it may call none of them."""
    tutor = _Scripted(rounds=_always_a_call)
    result = await _with_tools(tutor, {"draw": lambda _: {"ok": True}})

    assert len(tutor.conversations) == MOST_TOOL_ROUNDS + 1
    assert all(tools for _, tools in tutor.conversations)
    assert tutor.choices[-2:] == ["auto", "avoid"]
    last, _ = tutor.conversations[-1]
    assert last[-1] == {"role": "user", "content": FINISH_IN_WORDS}
    assert last[-2]["role"] == "tool", "after what its last calls gave it"
    assert result.text == "In words."


NOTE = ToolCall(id="n1", name="write_file", input={"path": "/tutor/progress.md", "content": "Shaky: averages"})
NOTING = {"write_file": lambda _: {"ok": True, "text": "Wrote /tutor/progress.md."}}
HINT = "Look at line 3: what is `total` divided by there, and how many numbers are in the list? " \
    "Try it with one more number in the list, and tell me what you see."


def _in_turn(*rounds: Sequence[Any]) -> _Scripted:
    """A tutor that says these, a round each."""
    left = list(rounds)
    return _Scripted(rounds=lambda _: left.pop(0))


async def test_a_tutor_that_keeps_notes_after_its_reply_is_asked_not_to_say_it_again():
    """The notes' results have to go back to the model, and asked to go on
    from them some models say the whole reply again. So it is told to say one
    word if it is done, which nobody is shown."""
    tutor = _in_turn([HINT, NOTE], ["DO", "NE", "."])
    result = await _with_tools(tutor, NOTING)

    after_notes, _ = tutor.conversations[-1]
    assert after_notes[-1] == {"role": "user", "content": CLOSE_AFTER_NOTES}
    assert (result.text, result.failure) == (HINT, None)
    assert [part["type"] for part in result.parts or []] == ["text", "tool"]


async def test_more_notes_after_the_word_do_not_bring_the_reply_back():
    tutor = _in_turn([HINT, NOTE], ["DONE", NOTE], ["DONE"])
    result = await _with_tools(tutor, NOTING)
    assert tutor.conversations[-1][0][-1]["content"] == CLOSE_AFTER_NOTES
    assert result.text == HINT


@pytest.mark.parametrize("said", [["Do", "n't forget line 4."], ["DONE", ", and now line 4."], ["Line 4 ", "is DONE"], ["\n\n", "Line 4."]])
async def test_what_a_tutor_goes_on_to_say_after_its_notes_is_said_whole(said: list[str]):
    result = await _with_tools(_in_turn([HINT, NOTE], said), NOTING)
    assert result.text == HINT + "".join(said)


@pytest.mark.parametrize(
    "first", [["Let me note where you are first.", NOTE], [HINT, DRAW], [HINT, NOTE, DRAW]],
    ids=["a preamble", "another tool", "notes and another tool"],
)
async def test_a_tutor_that_may_not_have_replied_yet_is_not_asked_to_close(first: list[Any]):
    tutor = _in_turn(first, ["DONE"])
    result = await _with_tools(tutor, {**NOTING, "draw": lambda _: {"ok": True}})
    assert tutor.conversations[-1][0][-1]["role"] == "tool"
    assert result.text.endswith("DONE"), "nobody asked for the word, so it is the tutor's own"


async def test_a_tutor_that_kept_notes_and_said_nothing_is_told_the_student_has_no_reply():
    """Claude's newer models hide what they say before a call, so a reply said
    there never came, and the model went on as if it had been read."""
    tutor = _in_turn([NOTE], [HINT])
    result = await _with_tools(tutor, NOTING)
    assert tutor.conversations[-1][0][-1] == {"role": "user", "content": NOTHING_SAID_YET}
    assert (result.text, result.failure) == (HINT, None)


@pytest.mark.parametrize("before", [[], [[NOTE]], [[DRAW]]], ids=["at once", "after notes", "after another tool"])
async def test_an_answer_that_ends_without_a_word_is_asked_for_once_more(before: list[list[Any]]):
    tutor = _in_turn(*before, ["\n"], [HINT])
    result = await _with_tools(tutor, {**NOTING, "draw": lambda _: {"ok": True}})
    assert tutor.conversations[-1][0][-1] == {"role": "user", "content": NOTHING_SAID_YET}
    assert (result.text.strip(), result.failure) == (HINT, None)


async def test_being_asked_for_words_on_the_last_round_does_not_lift_the_bound():
    tutor = _in_turn(*[[DRAW]] * (MOST_TOOL_ROUNDS - 1), [], [DRAW], ["In words."])
    result = await _with_tools(tutor, {"draw": lambda _: {"ok": True}})
    assert tutor.choices[-2:] == ["auto", "avoid"]
    assert result.text == "In words."


async def test_an_answer_that_never_says_a_word_has_failed():
    """So that the student is told to ask again, rather than shown a blank."""
    tutor = _in_turn([], [])
    result = await _with_tools(tutor, {})
    assert (result.text, len(tutor.conversations)) == ("", 2)
    assert result.failure


async def test_notes_that_were_not_kept_are_the_tutors_to_put_right():
    tutor = _in_turn([HINT, NOTE], ["I could not write that down."])
    await _with_tools(tutor, {"write_file": lambda _: {"ok": False, "text": "Too long."}})
    assert tutor.conversations[-1][0][-1]["role"] == "tool"


async def test_an_answer_that_has_used_its_tokens_finishes_in_words():
    """Rounds bound how often a model may look, not how much it reads: eight
    long files a round is several dollars by the twelfth. So the tokens are
    bounded too, the cached ones with the rest, and the answer still ends in
    words rather than in the middle."""

    def reading(tools: Sequence[Any]) -> list[Any]:
        return [DRAW, Usage(100, 50, 40_000, 10_000)] if tools else ["What I have so far.", Usage(100, 50, 0, 0)]

    tutor = _Scripted(rounds=reading)
    result = await _with_tools(tutor, {"draw": lambda _: {"ok": True}}, Limits(tokens_per_answer=100_000))
    assert tutor.choices == ["auto", "avoid"], "50,150 a round, and another would be over"
    assert (result.text, result.failure) == ("What I have so far.", None)

    unlimited = _Scripted(rounds=reading)
    await _with_tools(unlimited, {"draw": lambda _: {"ok": True}}, Limits(tokens_per_answer=None))
    assert len(unlimited.choices) == MOST_TOOL_ROUNDS + 1


async def test_a_model_that_calls_a_tool_when_told_to_finish_is_made_to_answer():
    """Told to finish and still able to call, for the sake of the provider's
    cache, a model may call all the same. That call is not carried out, and
    it is asked once more with no way to make one."""
    drawn: list[Any] = []
    tutor = _Scripted()
    tutor.converse = lambda messages, tools, model, level, tool_choice="auto", session=None: tutor._said(  # type: ignore[method-assign]
        ["In words."] if tool_choice == "none" else [DRAW]
    )
    result = await _with_tools(tutor, {"draw": lambda tool_input: drawn.append(tool_input) or {"ok": True}})
    assert len(drawn) == MOST_TOOL_ROUNDS
    assert (result.text, result.failure) == ("In words.", None)


async def test_a_call_on_the_last_round_is_not_carried_out():
    """A model that calls anyway, when told to call nothing, is not obeyed:
    the answer ends there."""
    drawn: list[Any] = []
    tutor = _Scripted(rounds=lambda _: [DRAW, Usage(10, 1, None, None)])
    tutor.converse = lambda messages, tools, model, level, tool_choice="auto", session=None: tutor._said([DRAW, Usage(10, 1, None, None)])  # type: ignore[method-assign]
    result = await _with_tools(tutor, {"draw": lambda tool_input: drawn.append(tool_input) or {"ok": True}})

    assert len(drawn) == MOST_TOOL_ROUNDS
    assert sum(1 for part in result.parts or [] if part["type"] == "tool") == MOST_TOOL_ROUNDS


async def test_every_round_is_billed():
    tutor = _Scripted(rounds=_always_a_call)
    result = await _with_tools(tutor, {"draw": lambda _: {"ok": True}})

    rounds = MOST_TOOL_ROUNDS + 1
    assert result.usage == Usage(10 * rounds, rounds, None, None)


async def test_a_round_that_failed_is_billed_too(monkeypatch: pytest.MonkeyPatch):
    """A stream that breaks halfway was still charged for what it read and
    said, so the answer's cost counts it (`providers.base.Event`)."""
    install(monkeypatch, anthropic, Vendor([*anthropic_tools.ANSWER[:3], RuntimeError("overloaded")]))
    generations, recorder = Generations(Tutor(providers=(AnthropicProvider(),), fallback=None), now=_Wall()), _Recorded()
    generations.start(ASKED, recorder)
    result = await recorder.wait()

    assert (result.text, result.failure) == ("Sunny.", "overloaded")
    assert result.usage is not None and result.usage.input_tokens == 100

    install(monkeypatch, anthropic, Vendor([*anthropic_tools.ANSWER[:3], RuntimeError("overloaded")]))
    result = await _with_tools(Tutor(providers=(AnthropicProvider(),), fallback=None), {})
    assert (result.text, result.failure) == ("Sunny.", "overloaded")
    assert result.usage is not None and result.usage.input_tokens == 100


async def test_the_model_s_turn_goes_back_as_the_provider_gave_it():
    """The provider's turn carries what it needs to go on from it (thinking
    and its signatures; see `providers.base.Tool`), so it is sent back whole."""
    turn = {"role": "assistant", "content": "", "tool_calls": ["..."], "anthropic_content": ["signed"]}
    tutor = _Scripted(rounds=lambda offered: [DRAW, turn] if offered else ["Done."])
    await _with_tools(tutor, {"draw": lambda _: {"ok": True, "text": "drawn"}})

    second, _ = tutor.conversations[1]
    assert second[-2] is turn
    assert second[-1] == {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "drawn"}],
    }


async def test_a_browser_that_never_answers_a_call_is_given_up_on(monkeypatch: pytest.MonkeyPatch):
    """The model is told to carry on without it, and the answer goes on."""
    monkeypatch.setattr("llms.tutor.generations.TOOL_WAIT_SECONDS", 0.01)
    tutor = _Scripted(rounds=lambda offered: [DRAW] if len(tutor.conversations) == 1 else ["Without it."])
    result = await _with_tools(tutor, server={})  # `draw` is the browser's

    assert result.failure is None
    assert result.text == "Without it."
    [part] = [part for part in result.parts or [] if part["type"] == "tool"]
    assert part["result"]["ok"] is False
    assert "did not answer" in part["result"]["text"]


async def test_a_tool_that_was_not_offered_is_refused_and_never_reaches_the_browser():
    """A model can name a tool it was not given -- one a course's settings
    left out, such as `propose_edit` where the tutor may not change the
    work. The call is refused here, never sent to the browser to carry out,
    and the answer goes on."""
    events: list[dict[str, Any]] = []
    tutor = _Scripted(
        rounds=lambda offered: [ToolCall(id="c1", name="propose_edit", input={"path": "main.py"})]
        if len(tutor.conversations) == 1
        else ["Without it."]
    )

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations, recorder = Generations(tutor, now=_Wall()), _Recorded()
    token = generations.start_with_tools(ASKED, recorder, None, None, [DRAWING], {}, pictures)
    generation = generations.claim(token)
    assert generation is not None
    async for delta in generation.follow():
        if isinstance(delta, dict):
            events.append(delta)
    result = await recorder.wait()

    assert (result.failure, result.text) == (None, "Without it.")
    [call] = [event for event in events if event["type"] == "tool"]
    assert call["name"] == "propose_edit" and call["client"] is False
    [part] = [part for part in result.parts or [] if part["type"] == "tool"]
    assert part["result"]["ok"] is False
    assert "no tool named propose_edit" in part["result"]["text"]


async def test_a_server_tool_that_fails_is_told_to_the_model_and_the_answer_goes_on():
    """A read that raises -- a database hiccup, a bug -- is one failed call,
    not a failed answer."""

    async def broken(_: Any) -> dict[str, Any]:
        raise RuntimeError("the database went away")

    tutor = _Scripted(rounds=lambda offered: [DRAW] if len(tutor.conversations) == 1 else ["Without it."])
    result = await _with_tools(tutor, {"draw": broken})

    assert (result.failure, result.text) == (None, "Without it.")
    second, _ = tutor.conversations[1]
    assert second[-1] == {
        "role": "tool",
        "tool_call_id": "c1",
        "content": [{"type": "text", "text": "That tool failed: the database went away. Carry on without it."}],
        "is_error": True,
    }


def test_a_conversation_s_name_is_its_own_and_says_nothing_of_whose_it_is(monkeypatch: pytest.MonkeyPatch):
    """It is sent to OpenRouter. The same for one person's every question in a
    workspace; another's is another; and made with a key only this process
    has, so knowing the ids is not enough to know the name."""
    work, ada, ben = uuid4(), uuid4(), uuid4()
    name = name_conversation(work, ada)
    assert name == name_conversation(work, ada)
    assert len({name, name_conversation(work, ben), name_conversation(uuid4(), ada)}) == 3
    assert not any(one.hex in name or name in one.hex for one in (work, ada))

    monkeypatch.setattr("llms.tutor.generations._CONVERSATION_KEY", b"another process")
    assert name_conversation(work, ada) != name
