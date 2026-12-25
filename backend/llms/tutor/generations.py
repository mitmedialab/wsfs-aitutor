"""Every answer being given in this process.

Answering is slower than a request should be, so asking and reading the answer
are two calls: the first records the question and starts the work, the second
attaches to it. In between, the work belongs to nobody -- which is the point.
A person who asks and closes the tab has still asked, and the answer is
written down whether or not anyone was listening. Losing the connection loses
the live text and nothing else; the transcript has it.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import itertools
import logging
import secrets
import time
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any, Awaitable, Callable, Mapping, Sequence, cast
from uuid import UUID

from .contract import QueryReceipt, CutShort, SentRead
from .generation import AnswerRecord, Generation, SoFar, parts_of, pieces_of
from .limits import Limits
from .models import ChatAnswer
from .rounds import (
    CLOSE_AFTER_NOTES,
    FINISH_IN_WORDS,
    MOST_TOOL_ROUNDS,
    NOTE_TOOLS,
    NOTHING_SAID_YET,
    SHORTEST_REPLY,
    Closing,
    Preparer,
    ServerTool,
    add_usage,
    finish_result,
    prepare_call,
    run_server_tool,
    total_tokens,
)
from .tutor import ChatMessage, ITutor, ThinkingEffort, Usage

logger = logging.getLogger(__name__)


LIFETIME_AFTER_END = timedelta(minutes=5)
"""How long a finished generation stays attachable.

Long enough for a client that asked and was slow to attach; short enough that
a process answering all day does not hold every answer it ever gave. What is
dropped is only the live copy -- the answer itself is a row.
"""


Save = Callable[[int, SoFar], Awaitable[None]]
"""Keeps what is new in an answer from the piece of this index on
(`recording.Recorder.save`). Called again with the same index, it has at
least what it had before."""

SAVE_EVERY = 1.0
"""Seconds between two: how much of an answer a server that dies loses."""


@dataclass(eq=False)
class Place:
    """One question's place among those this process has in hand, and whose it is.

    HELD BEFORE ANYTHING IS READ OR WRITTEN FOR THE QUESTION. So the same one
    sent again finds it, and a person's questions in progress are counted
    without a gap: briefing the tutor waits on the database and a decider, and
    a hundred questions sent at once would each find none ahead of them. It is
    kept as long as its answer's token is, so that the question names the
    answer: to stop it, and to hear it from another tab."""

    question: UUID
    workspace: UUID
    person: UUID
    is_counted: bool = False
    """Its answer costs something, so it counts until it has ended (`Generations.take`)."""
    answer: Generation | None = None
    """Once it has begun."""
    sent: list[SentRead] | None = None
    """What went with it before the tutor saw it."""
    settled: asyncio.Event = field(default_factory=asyncio.Event)
    """Set when the request that asked is over: the answer has begun, or that
    request will not begin one."""

    @property
    def receipt(self) -> QueryReceipt:
        """What whoever asks is told: the same the first time and every time after."""
        assert self.answer is not None
        return QueryReceipt(message_id=self.question, token=self.answer.token, sent=self.sent)


_CONVERSATION_KEY = secrets.token_bytes(32)
"""This process's own, and never written down."""


def name_conversation(workspace_id: UUID, user_id: UUID) -> str:
    """A name for one person's conversation in one workspace, to give a model
    provider: the same for every question of it, and telling whoever holds it
    nothing. It is a keyed hash, so not even somebody who knows the ids can
    work out whose it is. A restart renames every conversation, which costs
    one missed cache each."""
    return hmac.new(_CONVERSATION_KEY, workspace_id.bytes + user_id.bytes, "sha256").hexdigest()[:32]


class Generations:
    """Every answer being written in this process, by the token that names it.

    IN MEMORY, AND THAT IS THE POINT. A token here is not a durable fact like
    the stream's -- it names a generation running in THIS process, and one
    claimed anywhere else would name work that host is not doing. What is
    durable is the answer, which is a row, written when the generation ends
    whether or not anybody was listening, and until then what it has said
    (`recording.py`).
    """

    def __init__(
        self,
        tutor: ITutor,
        now: Any,
        clock: Callable[[], float] = time.monotonic,
        limits: Limits = Limits(),
    ) -> None:
        self._tutor = tutor
        self._limits = limits
        self._now = now
        self._clock = clock
        """A MONOTONIC CLOCK, and separate from `now` on purpose. `now` says
        when a thing happened and has to be a wall clock to be comparable with
        every other timestamp here; a DURATION measured on a wall clock is
        wrong whenever one is adjusted underneath it, which is rare, silent,
        and exactly the kind of outlier that would survive into a study. Taken
        as an argument for the same reason `now` is: so a test can say how long
        something took instead of waiting for it to take that long."""
        self._live: dict[str, Generation] = {}
        self._running_tasks: set[asyncio.Task[None]] = set()
        self._places: dict[UUID, Place] = {}

    @property
    def limits(self) -> Limits:
        """What may be spent. See `limits.py`."""
        return self._limits

    def hold(self, place: Place) -> Place:
        """The place `place`'s question has: this one from now on, unless it is
        already in hand."""
        return self._places.setdefault(place.question, place)

    def take(self, place: Place) -> bool:
        """Count `place`'s question among those being answered, or answer False:
        its person has as many in progress as they may."""
        most = self._limits.answers_at_once
        if most is not None and most <= sum(
            1
            for one in self._places.values()
            if one.is_counted and one.person == place.person and not (one.answer and one.answer.done)
        ):
            return False
        place.is_counted = True
        return True

    def settle(self, place: Place) -> None:
        """The request that asked is over. A question it began no answer to is
        let go: whoever waits for it asks as if they were the first."""
        if place.answer is None:
            self._let_go(place)
        place.settled.set()

    def _let_go(self, place: Place) -> None:
        if self._places.get(place.question) is place:
            del self._places[place.question]

    def answer_to(self, question: UUID, workspace: UUID, person: UUID) -> Generation | None:
        """The answer `person` is being given, or was a moment ago, to a
        question of theirs in this workspace. Nobody else's: what somebody
        asks a tutor is theirs."""
        place = self._places.get(question)
        if place is None or (place.workspace, place.person) != (workspace, person):
            return None
        return place.answer

    @property
    def model(self) -> str:
        """The model a question that names none gets. See `ITutor.model`."""
        return self._tutor.model

    @property
    def offered_models(self) -> Sequence[str]:
        """What a question may name. See `ITutor.offered_models`."""
        return self._tutor.offered_models

    def list_thinking_levels(self, model: str | None = None) -> Sequence[ThinkingEffort]:
        """Which levels a model offers. See `ITutor.list_thinking_levels`."""
        return self._tutor.list_thinking_levels(model)

    def find_default_level(self, model: str | None = None) -> ThinkingEffort | None:
        """A model's own default level. See `ITutor.find_default_level`."""
        return self._tutor.find_default_level(model)

    @property
    def tutor(self) -> ITutor:
        """The tutor itself, for the one caller that is not a conversation."""
        return self._tutor

    def start(
        self,
        conversation: Sequence[ChatMessage],
        record: Any,
        model: str | None = None,
        thinking_level: ThinkingEffort | None = None,
        place: Place | None = None,
    ) -> str:
        """Begin answering, and answer with the token to listen on.

        `record` is handed a `AnswerRecord` and is what writes it down. It is
        passed in rather than done here so this class owns the generation and
        nothing else -- it has no session, and should not have one.

        `model` and `thinking_level` are what this question asked for, if it asked.
        Nothing here checks either against what is offered: the route does,
        before this is reached, because a refusal is an answer to a REQUEST and
        by the time there is a generation there is nobody left to refuse.
        `place` is the question's.
        """
        return self._launch(
            lambda generation: self._write(generation, conversation, record, model, thinking_level), place
        )

    def start_with_tools(
        self,
        conversation: Sequence[ChatMessage],
        record: Any,
        model: str | None,
        thinking_level: ThinkingEffort | None,
        tools: Sequence[Any],
        server: Mapping[str, ServerTool],
        pictures: Callable[[Sequence[str]], Awaitable[list[dict[str, Any]]]],
        preparers: Mapping[str, Preparer] | None = None,
        session: str | None = None,
        place: Place | None = None,
        save: Save | None = None,
    ) -> str:
        """`start`, for a tutor that may use tools. See `briefing.py` and
        `kit.py`.

        `server` does the tools that need nothing from the browser; every
        other call goes to the browser in the answer stream and waits for its
        result. `pictures` turns the sha256s a result names into image parts
        the model can see. `preparers` fill in a browser call's input with
        what only the server has, answer it without the browser, or finish
        its result: see `Preparer`. `session` names the conversation to the
        provider (`name_conversation`). `place` is the question's, and `save`
        keeps the answer as it is given, as `record` does once it has ended.
        """
        return self._launch(
            lambda generation: self._converse(
                generation, conversation, record, model, thinking_level, tools, server, pictures, preparers or {}, session, save
            ),
            place,
        )

    async def _converse(
        self,
        generation: Generation,
        conversation: Sequence[ChatMessage],
        record: Any,
        model: str | None,
        thinking_level: ThinkingEffort | None,
        tools: Sequence[Any],
        server: Mapping[str, ServerTool],
        pictures: Callable[[Sequence[str]], Awaitable[list[dict[str, Any]]]],
        preparers: Mapping[str, Preparer],
        session: str | None,
        save: Save | None,
    ) -> None:
        tutor = cast(Any, self._tutor)
        offered_names = {tool.name for tool in tools}
        model_name = model or tutor.model
        level = thinking_level or tutor.find_default_level(model)
        failure: str | None = None
        cut_short: CutShort | None = None
        start_time = self._clock()
        first: float | None = None
        usage: Usage | None = None

        def measure(at: int = 0) -> SoFar:
            """What it has come to, with its pieces from this index on."""
            return SoFar(
                pieces=generation.pieces[at:],
                first_ms=None if first is None else round((first - start_time) * 1000),
                total_ms=round((self._clock() - start_time) * 1000),
                usage=usage,
            )

        saving = None if save is None else asyncio.create_task(self._save_as_it_goes(generation, measure, save))
        try:
            generation.begin()
            messages: list[Any] = tutor.messages(conversation)
            choice = "auto"
            has_replied = False
            was_asked_for_words = False
            for round_ in itertools.count():
                calls: list[Any] = []
                closing = Closing() if has_replied else None
                turn: dict[str, Any] | None = None
                before, in_this_round = usage, 0
                text = ""
                stream = tutor.converse(messages, tools, model, thinking_level, tool_choice=choice, session=session)
                # Closed here however this round ends, so that an answer
                # stopped while its words are being passed on does not leave
                # the provider's stream, and its bill, running.
                async with contextlib.aclosing(stream):
                    async for piece in stream:
                        if isinstance(piece, Usage):
                            usage = piece if before is None else add_usage(before, piece)
                            in_this_round = total_tokens(piece)
                        elif isinstance(piece, str):
                            text += piece
                            said = piece if closing is None else closing.pass_on(piece)
                            if first is None and said:
                                first = self._clock()
                            if said:
                                await generation.add(said)
                        elif isinstance(piece, dict):
                            turn = piece
                        else:
                            calls.append(piece)
                if closing is not None and (unsaid := closing.finish()):
                    await generation.add(unsaid)
                if not calls or choice == "none":
                    # AN ANSWER HAS WORDS. One without is asked for them once.
                    if generation.text.strip():
                        break
                    if was_asked_for_words:
                        failure = "The model ended its answer without a word."
                        break
                    was_asked_for_words = True
                    messages.append({"role": "user", "content": NOTHING_SAID_YET})
                    continue
                if choice == "avoid":
                    # Told it had no more calls, it made one. The same again,
                    # and now it cannot.
                    choice = "none"
                    continue
                # The model's turn goes back as the provider gave it: its
                # calls, and whatever of its own it needs to go on from them
                # (see `Tool` in `llms/providers/base.py`).
                messages.append(turn or {"role": "assistant", "content": text})
                has_kept_notes = all(call.name in NOTE_TOOLS for call in calls)
                for call in calls:
                    result = await self._carry_out(generation, call, round_, offered_names, server, preparers)
                    has_kept_notes = has_kept_notes and result["ok"]
                    content: list[dict[str, Any]] = [
                        {"type": "text", "text": result["text"] or ("done" if result["ok"] else "failed")}
                    ]
                    if result["images"]:
                        content.extend(await pictures(result["images"]))
                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call.id,
                            "content": content,
                            **({} if result["ok"] else {"is_error": True}),
                        }
                    )
                # THE LAST ROUND IS ASKED TO END IN WORDS, and only made to if
                # it does not. The tools are still declared: the history holds
                # calls, which Anthropic refuses without tools, and the tools
                # begin every provider's cached prefix.
                #
                # The next round sends this one again and more, so an answer
                # is out of tokens when that much would take it over.
                spent = 0 if usage is None else total_tokens(usage)
                most = self._limits.tokens_per_answer
                is_spent = most is not None and spent + in_this_round >= most
                if is_spent:
                    logger.warning("An answer had used %s tokens after %s rounds, and was told to finish", spent, round_ + 1)
                if is_spent or round_ + 1 >= MOST_TOOL_ROUNDS:
                    messages.append({"role": "user", "content": FINISH_IN_WORDS})
                    choice = "avoid"
                    has_replied = False
                    continue
                # A REPLY, THEN NOTES ON IT, IS A WHOLE ANSWER. The notes'
                # results still have to go back, and a model asked to go on
                # from them tends to say its reply again.
                has_replied = has_kept_notes and (has_replied or len(text.strip()) >= SHORTEST_REPLY)
                if has_replied:
                    messages.append({"role": "user", "content": CLOSE_AFTER_NOTES})
                elif has_kept_notes and not generation.text.strip():
                    messages.append({"role": "user", "content": NOTHING_SAID_YET})
        except asyncio.CancelledError:
            cut_short = generation.was_canceled()
            if cut_short == "interrupted":
                raise
        except Exception as reason:  # noqa: BLE001 -- reported, not swallowed
            failure = str(reason) or reason.__class__.__name__
        finally:
            for pending in generation.pending_calls.values():
                pending.cancel()
            generation.pending_calls.clear()
            whole = measure()
            await generation.refuse_unanswered(f"Not done: the answer was {cut_short or 'cut off'}.")
            await generation.end(failure, self._now(), cut_short)
            if saving is not None:
                await asyncio.wait({saving})  # so that nothing is kept beside the answer after it
            try:
                await record(
                    AnswerRecord(
                        text=generation.text,
                        failure=failure,
                        model=model_name,
                        thinking_level=level,
                        first_ms=whole.first_ms,
                        total_ms=whole.total_ms,
                        usage=whole.usage,
                        parts=parts_of(generation.pieces),
                        cut_short=cut_short,
                    )
                )
            except Exception as reason:  # noqa: BLE001 -- see `_write`
                _log_lost_answer(reason)

    async def _carry_out(
        self,
        generation: Generation,
        call: Any,
        round_: int,
        offered_names: set[str],
        server: Mapping[str, ServerTool],
        preparers: Mapping[str, Preparer],
    ) -> dict[str, Any]:
        """One call the model made, here or in the browser: its result
        (`{ok, text, images, data}`), with both said to whoever listens."""
        # ONLY WHAT WAS OFFERED IS CARRIED OUT. A model can name a tool it was
        # not given -- one the course's settings left out, say -- and that call
        # must not reach the browser, which would carry it out.
        is_offered = call.name in offered_names
        on_server = is_offered and call.name in server
        browser_input, result_without_browser, finish = call.input, None, None
        if not is_offered:
            result_without_browser = {
                "ok": False,
                "text": f"There is no tool named {call.name} here. Carry on with the tools you have.",
            }
        elif not on_server and call.name in preparers:
            browser_input, result_without_browser, finish = await prepare_call(preparers[call.name], call.input)
        # THE ROUND IS KEPT, from 0: the text between calls tells rounds apart
        # only when the model said something between them, and how many rounds
        # an answer took is what the prefill is measured by (`evals/reading.py`).
        await generation.add_event(
            {
                "type": "tool",
                "id": call.id,
                "name": call.name,
                "input": browser_input,
                "asked": call.input,
                "round": round_,
                "client": not on_server and result_without_browser is None,
            }
        )
        if on_server:
            result = await run_server_tool(server[call.name], call.input)
        elif result_without_browser is not None:
            result = result_without_browser
        else:
            try:
                result = await asyncio.wait_for(generation.expect(call.id), TOOL_WAIT_SECONDS)
                if finish is not None:
                    result = await finish_result(finish, result)
            except asyncio.TimeoutError:
                generation.pending_calls.pop(call.id, None)
                result = {
                    "ok": False,
                    "text": "The student's browser did not answer (the page may be "
                    "closed, or the board not open). Carry on without this.",
                }
        result = {
            "ok": bool(result.get("ok", True)),
            "text": str(result.get("text", ""))[:32_000],
            "images": list(result.get("images") or [])[:8],
            "data": result.get("data"),
        }
        await generation.add_event({"type": "tool_result", "id": call.id, **result})
        return result

    async def _save_as_it_goes(self, generation: Generation, measure: Callable[[int], SoFar], save: Save) -> None:
        """Keep what is new in an answer about once a second (`SAVE_EVERY`)
        until it ends. A time that fails is made up for by the next, and never
        gets in the way of the answer."""
        saved, usage = 0, None
        while True:
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(generation.ended.wait(), SAVE_EVERY)
            if generation.done:
                return
            so_far = measure(saved)
            if not so_far.pieces and so_far.usage == usage:
                continue
            try:
                await save(saved, so_far)
            except Exception as reason:  # noqa: BLE001 -- see above
                logger.warning("What the tutor has said so far was not kept: %s", getattr(reason, "orig", None) or type(reason).__name__)
                continue
            saved, usage = saved + len(so_far.pieces), so_far.usage

    def answer_with(self, text: str, record: Any, place: Place | None = None) -> str:
        """Answer with fixed text, without asking the tutor.

        Used when the host refuses the question -- the student still gets a
        turn in their transcript, and it says why.
        """
        return self._launch(lambda generation: self._say(generation, text, record), place)

    def give_again(self, answer: ChatAnswer, place: Place) -> str:
        """An answer that is written down, to be heard again: the tutor is not
        asked."""
        self._forget_the_stale()
        generation = place.answer = Generation(
            pieces=pieces_of(answer),
            done=True,
            failure=answer.failure,
            cut_short=cast(CutShort | None, answer.cut_short),
            finished_at=self._now(),
        )
        self._live[generation.token] = generation
        return generation.token

    def _launch(self, work: Callable[[Generation], Any], place: Place | None = None) -> str:
        self._forget_the_stale()
        generation = Generation()
        self._live[generation.token] = generation
        if place is not None:
            place.answer = generation
        task = asyncio.create_task(work(generation))
        self._running_tasks.add(task)
        task.add_done_callback(self._running_tasks.discard)
        return generation.token

    async def _say(self, generation: Generation, text: str, record: Any) -> None:
        await generation.add(text)
        await generation.end(None, self._now())
        try:
            await record(
                AnswerRecord(
                    text=text,
                    failure=None,
                    model=self._tutor.model,
                    thinking_level=None,
                    first_ms=0,
                    total_ms=0,
                    usage=None,
                )
            )
        except Exception as reason:  # noqa: BLE001
            _log_lost_answer(reason)

    async def interrupt(self) -> None:
        """The server is going away: every answer under way ends where it is,
        and is written down so. Not waited for long: what was kept as they were
        given is written down at the next start (`recording.py`)."""
        for generation in self._live.values():
            generation.interrupt()
        if self._running_tasks:
            _ = await asyncio.wait(self._running_tasks, timeout=5)

    def claim(self, token: str) -> Generation | None:
        """The generation a token names, or nothing if it names none.

        NOT single-use, unlike the stream's. A stream token buys a position in
        a sequence and spending it twice would replay it; this one names work
        that is happening anyway, and a page that reloaded mid-answer being
        able to pick it up again is a feature rather than a hole. It stops
        working when the answer is old, not when it is read
        (`test_a_token_names_its_answer_until_the_answer_is_old`).
        """
        return self._live.get(token)

    async def _write(
        self,
        generation: Generation,
        conversation: Sequence[ChatMessage],
        record: Any,
        model: str | None = None,
        thinking_level: ThinkingEffort | None = None,
    ) -> None:
        model_name = model or self._tutor.model
        level = thinking_level or self._tutor.find_default_level(model)
        """WHAT IS RECORDED IS WHAT WAS ASKED FOR, resolved here rather than
        read off the tutor afterwards -- the tutor's own `model` is the default
        and would name the wrong one on every question that chose. Written down
        even when the generation fails, because a failed turn whose model is
        blank is the one turn a comparison most wants to see.

        THE LEVEL IS RESOLVED THE SAME WAY, so a question that named none is
        recorded at the level it was actually answered at rather than as
        nothing. It is still nullable, for the model that has no levels to
        choose between and for every row written before any of this existed.
        See `test_a_failed_answer_is_recorded_with_the_model_and_level_it_was_asked_for`.
        """
        failure: str | None = None
        cut_short: CutShort | None = None
        start_time = self._clock()
        first: float | None = None
        usage: Usage | None = None
        try:
            generation.begin()
            async for delta in self._tutor.answer(conversation, model, thinking_level):
                if isinstance(delta, Usage):
                    usage = delta
                    continue
                if first is None and delta:
                    # The first delta that says anything: providers open with
                    # empty frames. See `test_time_to_first_character_is_counted_from_the_first_that_says_something`.
                    first = self._clock()
                await generation.add(delta)
        except asyncio.CancelledError:
            cut_short = generation.was_canceled()
            if cut_short == "interrupted":
                raise
        except Exception as reason:  # noqa: BLE001 -- reported, not swallowed
            failure = str(reason) or reason.__class__.__name__
        finally:
            end_time = self._clock()
            await generation.end(failure, self._now(), cut_short)
            try:
                await record(
                    AnswerRecord(
                        text=generation.text,
                        failure=failure,
                        model=model_name,
                        thinking_level=level,
                        first_ms=None if first is None else round((first - start_time) * 1000),
                        total_ms=round((end_time - start_time) * 1000),
                        usage=usage,
                        cut_short=cut_short,
                    )
                )
            except Exception as reason:  # noqa: BLE001
                """The answer is lost from the transcript and was still shown.

                Nothing better is available here: the person is reading it, and
                raising would only turn a database problem into an unhandled
                task exception nobody sees. The log says it happened.
                """
                _log_lost_answer(reason)

    def _forget_the_stale(self) -> None:
        """Drop finished generations nobody is coming back for.

        Only the live copy: the answer is a row, and `LIFETIME_AFTER_END` is
        about how long a listener may be late, not about how long an answer
        lasts.
        """
        cutoff = self._now() - LIFETIME_AFTER_END
        for token, generation in list(self._live.items()):
            if generation.finished_at is not None and generation.finished_at < cutoff:
                del self._live[token]
        for place in list(self._places.values()):
            if place.answer is not None and place.answer.token not in self._live:
                self._let_go(place)


def _log_lost_answer(reason: Exception) -> None:
    """Say in the log that an answer was shown and not kept: what was kept of
    it as it was given (`recording.py`) is written down at the next start. The
    database's own words, not SQLAlchemy's, which quote the row: a student's
    answer."""
    logger.error("An answer was shown but not kept: %s", getattr(reason, "orig", None) or type(reason).__name__)

TOOL_WAIT_SECONDS = 120
"""How long to wait for the browser to carry out a tool (running Python
the first time loads the kernel, which can take most of a minute). After
that the model is told the browser did not answer, and carries on."""
