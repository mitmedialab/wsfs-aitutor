"""An answer survives the process that is giving it: what has been said is
kept as it is said, and the next process to start writes down what the last
one was in the middle of."""

from __future__ import annotations

import asyncio
import json
from typing import Any, AsyncIterator
from uuid import UUID, uuid4

import pytest
from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from database.away import DatabaseAway
from llms.providers.base import ToolCall
from llms.tutor import recording, routes
from llms.tutor import tutor as tutoring
from llms.tutor.models import ChatAnswer, ChatPrefill, ChatSaidSoFar, ChatTiming, ChatUsage
from llms.tutor.recording import take_up_unfinished
from database.sqlmodel_utils.associations import now
from llms.tutor.generation import Generation, SoFar
from llms.tutor.generations import Generations
from llms.tutor.tutor import Usage
from wsfs.backend import get_backend

from .generations import ASKED, _Recorded, _Scripted
from .routes import _answer_with, _kept, subscribed
from .stopping import _until

HISTORY = ToolCall("c1", "file_history", {"path": "nowhere.py"})
SHOW = ToolCall("c2", "show_lines", {"path": "nowhere.py", "start_line": 1, "end_line": 2})
SOON = 0.02


class _Paced(_Scripted):
    """Answers in two rounds: words and a call in the first, and in the second
    whatever it is handed to say, until it is handed `None`."""

    def __init__(self) -> None:
        super().__init__()
        self.to_say: asyncio.Queue[Any] = asyncio.Queue()

    def converse(self, messages: Any, tools: Any, *more: Any, **options: Any) -> AsyncIterator[Any]:
        self.conversations.append((messages, tools))
        return self._first() if len(self.conversations) == 1 else self._rest()

    async def _first(self) -> AsyncIterator[Any]:
        yield Usage(900, 1, None, None)
        yield "Let me look. "
        yield HISTORY
        yield Usage(900, 30, None, None)

    async def _rest(self) -> AsyncIterator[Any]:
        yield Usage(1_000, 1, 800, None)
        while (piece := await self.to_say.get()) is not None:
            yield piece


class _Asked:
    """A question being answered by `tutor`, of the made-up student."""

    def __init__(self, client: TestClient, session: TestSession, at: str, header: Any) -> None:
        self.client, self.session, self.at, self.header = client, session, at, header
        self.question = str(uuid4())
        self.asking = {"message_id": self.question, "text": "why?"}

    async def ask(self) -> str:
        asked = await self.client.post(f"{self.at}/chat", headers=[self.header], json=self.asking)
        assert asked.status_code == 200, asked.text
        return asked.json()["token"]

    async def turn(self) -> dict[str, Any]:
        [turn] = (await self.client.get(f"{self.at}/chat", headers=[self.header])).json()["turns"]
        return turn

    async def rows(self) -> list[ChatSaidSoFar]:
        kept = select(ChatSaidSoFar).order_by(col(ChatSaidSoFar.position))
        return list((await self.session.exec(kept, execution_options={"populate_existing": True})).all())

    async def said(self) -> str:
        return "".join(piece for row in await self.rows() for piece in row.said.get("pieces", ()) if isinstance(piece, str))

    async def answers(self) -> list[ChatAnswer]:
        return list((await self.session.exec(select(ChatAnswer), execution_options={"populate_existing": True})).all())

    async def until_said(self, words: str) -> None:
        async with asyncio.timeout(20):
            while not (await self.said()).endswith(words):
                await asyncio.sleep(SOON)


@pytest.fixture
async def asked(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
) -> _Asked:
    monkeypatch.setattr("llms.tutor.generations.SAVE_EVERY", SOON)
    at = await subscribed(test_session, test_student, test_workspace)
    return _Asked(test_client, test_session, at, test_student_header)


async def test_what_has_been_said_is_kept_as_it_is_said_and_only_the_answer_once_it_is_whole(asked: _Asked):
    with _answer_with(tutor := _Paced()) as generations:
        await asked.ask()
        await asked.until_said("Let me look. ")
        tutor.to_say.put_nowait("There is ")
        await asked.until_said("There is ")
        tutor.to_say.put_nowait("nothing")
        tutor.to_say.put_nowait(" there.")
        await asked.until_said("nothing there.")
        first, *rest = await asked.rows()
        assert (first.position, first.said) == (0, {"model": "default-model", "thinking_level": "default"})
        assert [row.position for row in rest] == sorted({row.position for row in rest})
        assert [piece for row in rest for piece in row.said["pieces"] if isinstance(piece, str)][0] == "Let me look. "
        assert len(await asked.rows()) == len(rest) + 1, "nothing is written while nothing is said"
        assert await asked.answers() == []

        tutor.to_say.put_nowait(None)
        await _kept(generations)
        [answer] = await asked.answers()
        assert (answer.text, answer.cut_short) == ("Let me look. There is nothing there.", None)
        assert await asked.rows() == []


async def test_the_next_process_writes_down_what_the_last_was_in_the_middle_of(asked: _Asked, test_session: TestSession):
    """As far as it had got, with what it had cost by then; and it is what the
    same question is answered with from then on."""
    with _answer_with(tutor := _Paced()) as last:
        await asked.ask()
        tutor.to_say.put_nowait("There is ")
        tutor.to_say.put_nowait(SHOW)
        await asked.until_said("There is ")
        # The process is killed here: its generations are gone, and never end.

        await take_up_unfinished(get_backend())
        [answer] = await asked.answers()
        assert (answer.text, answer.cut_short, answer.failure) == ("Let me look. There is ", "interrupted", None)
        assert await asked.rows() == []

        turn = await asked.turn()
        words, call, more = turn["parts"]
        assert (words["text"], call["name"], more["text"]) == ("Let me look. ", "file_history", "There is ")
        assert call["input"] == HISTORY.input and call["result"]["ok"] is False
        [usage] = (await test_session.exec(select(ChatUsage).where(ChatUsage.answer_id == answer.id))).all()
        assert (usage.input_tokens, usage.output_tokens, usage.cache_read_tokens) == (1_900, 31, 800)
        assert len((await test_session.exec(select(ChatTiming).where(ChatTiming.answer_id == answer.id))).all()) == 1
        assert len((await test_session.exec(select(ChatPrefill).where(ChatPrefill.answer_id == answer.id))).all()) == 1

        with _answer_with(again := _Paced()):
            heard = await asked.client.get(f"{asked.at}/chat/stream", params={"token": await asked.ask()}, headers=[asked.header])
            end = json.loads(heard.text.strip().split("\n\n")[-1].removeprefix("data: "))
            assert (end["text"], end["cut_short"]) == ("Let me look. There is ", "interrupted")
            assert again.conversations == [] and len(await asked.answers()) == 1
        await last.interrupt()


async def test_a_call_the_browser_had_not_answered_is_kept_as_not_done(asked: _Asked):
    class Draws(_Paced):
        async def _first(self) -> AsyncIterator[Any]:
            yield "Look. "
            yield SHOW

    with _answer_with(Draws()) as last:
        await asked.ask()
        async with asyncio.timeout(20):
            while len(await asked.rows()) < 2:
                await asyncio.sleep(SOON)
        await take_up_unfinished(get_backend())
        [_, call] = (await asked.turn())["parts"]
        assert call["result"]["text"] == "Not done: the answer was interrupted."
        await last.interrupt()


async def test_more_is_never_written_over_with_less(asked: _Asked):
    """Two processes at once: the second starts while the first is answering.
    The first has the whole of it, so what it writes is what stays; and what
    is left of an answer that is written is dropped, not taken up."""
    with _answer_with(tutor := _Paced()) as generations:
        await asked.ask()
        await asked.until_said("Let me look. ")
        await take_up_unfinished(get_backend())
        assert [one.cut_short for one in await asked.answers()] == ["interrupted"]

        tutor.to_say.put_nowait("Nothing.")
        tutor.to_say.put_nowait(None)
        await _kept(generations)
        [answer] = await asked.answers()
        assert (answer.text, answer.cut_short) == ("Let me look. Nothing.", None)

        asked.session.add(ChatSaidSoFar(message_id=UUID(asked.question), position=1, said={"pieces": ["Let"]}))
        await asked.session.commit()
        await take_up_unfinished(get_backend())
        [answer] = await asked.answers()
        assert (answer.text, await asked.rows()) == ("Let me look. Nothing.", [])


async def test_an_answer_that_ends_while_the_database_restarts_is_written_once_it_is_back(
    asked: _Asked, monkeypatch: pytest.MonkeyPatch
):
    """Once, also when what was lost is only the word that it was written."""
    monkeypatch.setattr(recording, "AGAIN_AFTER", (SOON, SOON, SOON))
    write, tries = recording.Recorder._record, 0

    async def cut_off(self: recording.Recorder, result: Any) -> None:
        nonlocal tries
        tries += 1
        if tries == 1:
            raise DatabaseAway("it is starting")
        await write(self, result)
        if tries == 2:
            raise DatabaseAway("it went away as it answered")

    monkeypatch.setattr(recording.Recorder, "_record", cut_off)
    with _answer_with(_Scripted(rounds=lambda _: ["All of it."])) as generations:
        await asked.ask()
        await _kept(generations)
    [answer] = await asked.answers()
    assert (answer.text, answer.cut_short, tries, await asked.rows()) == ("All of it.", None, 3, [])


async def test_what_could_not_be_kept_is_kept_with_what_comes_next(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr("llms.tutor.generations.SAVE_EVERY", SOON)
    kept: list[tuple[int, list[Any]]] = []
    tutor = _Paced()

    async def save(at: int, so_far: SoFar) -> None:
        kept.append((at, so_far.pieces))
        tutor.to_say.put_nowait(f"{len(kept)} ")
        if len(kept) == 1:
            raise ConnectionError("the database is restarting")
        if len(kept) == 3:
            tutor.to_say.put_nowait(None)

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    async def history(_: Any) -> dict[str, Any]:
        return {"ok": True, "text": "none"}

    generations, recorder = Generations(tutor, now=now), _Recorded()
    generation = generations.claim(
        generations.start_with_tools(ASKED, recorder, None, None, [], {"file_history": history}, pictures, save=save)
    )
    assert isinstance(generation, Generation)
    assert (await recorder.wait()).failure is None
    (first_at, first), (again_at, again), (third_at, third) = kept
    assert (first_at, again_at, again[: len(first)]) == (0, 0, first)
    assert third_at == len(again) and again + third == generation.pieces[: len(again) + len(third)]


async def test_a_page_that_hears_an_answer_is_told_the_server_is_there_while_nothing_is_said(
    asked: _Asked, monkeypatch: pytest.MonkeyPatch
):
    """So that one that hears nothing at all knows it is not, and looks for
    what became of the answer."""
    monkeypatch.setattr(routes, "HEARTBEAT_SECONDS", SOON)
    with _answer_with(tutor := _Paced()) as generations:
        token = await asked.ask()
        heard = asyncio.create_task(
            asked.client.get(f"{asked.at}/chat/stream", params={"token": token}, headers=[asked.header])
        )
        await _until(lambda: len(tutor.conversations) == 2)
        await asyncio.sleep(SOON * 10)
        tutor.to_say.put_nowait("Nothing.")
        tutor.to_say.put_nowait(None)
        [*before, last, end, _] = (await heard).text.split("\n\n")
        assert ": hb" in before
        assert "Nothing." in last and '"end"' in end
        await _kept(generations)


async def test_what_the_tutor_says_is_followed_at_once_by_a_comment(asked: _Asked):
    """Safari's engine can hold the last thing a stream brought until the next
    one comes: a call for the browser to carry out, which the answer waits for."""
    with _answer_with(tutor := _Paced()) as generations:
        token = await asked.ask()
        heard = asyncio.create_task(
            asked.client.get(f"{asked.at}/chat/stream", params={"token": token}, headers=[asked.header])
        )
        await _until(lambda: len(tutor.conversations) == 2)
        tutor.to_say.put_nowait("One.")
        await asyncio.sleep(SOON * 10)
        tutor.to_say.put_nowait("Two.")
        tutor.to_say.put_nowait(None)
        messages = (await heard).text.split("\n\n")
        one = next(at for at, message in enumerate(messages) if "One." in message)
        assert messages[one + 1] == ": hb" and "Two." in messages[one + 2]
        await _kept(generations)
