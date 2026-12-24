"""Stop: the tutor says no more, its provider is asked for no more, and what it
had said is kept as an answer its asker stopped."""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import Any, AsyncIterator, Callable
from uuid import UUID, uuid4

import pytest
from anthropic import AsyncAnthropic
from sqlmodel import select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.providers import anthropic
from llms.providers.anthropic import AnthropicProvider
from llms.tutor.contract import FAILED
from llms.tutor.llm import Tutor
from llms.tutor.models import ChatAnswer, ChatUsage
from database.sqlmodel_utils.associations import now
from llms.tutor.generation import AnswerRecord, Generation
from llms.tutor.generations import Generations
from llms.tutor.tutor import Usage

from .generations import ASKED, DRAW, DRAWING, _Recorded, _Scripted
from .routes import _answer_with, _kept, subscribed


class _Slow(_Scripted):
    """Says each of its words, then says nothing more until the test ends,
    unless it is stopped: which it notes."""

    def __init__(self, *script: Any) -> None:
        super().__init__(*script)
        self.was_closed = False

    async def _said(self, script: Any) -> AsyncIterator[Any]:
        try:
            for piece in self.script:
                yield piece
            await asyncio.Event().wait()
        finally:
            self.was_closed = True

    def converse(self, messages: Any, tools: Any, *_: Any, **__: Any) -> AsyncIterator[Any]:
        return self._said(())


async def _start(tutor: Any) -> tuple[Generation, _Recorded]:
    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations, recorder = Generations(tutor, now=now), _Recorded()
    generation = generations.claim(generations.start_with_tools(ASKED, recorder, None, None, [DRAWING], {}, pictures))
    assert generation is not None
    return generation, recorder


async def _until(is_so: Callable[[], bool]) -> None:
    async with asyncio.timeout(20):
        while not is_so():
            await asyncio.sleep(0.005)


async def _hear(generation: Generation) -> list[Any]:
    return [piece async for piece in generation.follow()]


async def test_stopping_keeps_what_was_said_and_what_it_cost_and_everybody_hears_the_end():
    tutor = _Slow(Usage(900, 1, None, None), "Half ", "an answer")
    generation, recorder = await _start(tutor)
    listeners = [asyncio.create_task(_hear(generation)) for _ in range(2)]
    await _until(lambda: len(generation.pieces) == 2)

    generation.stop()
    assert await asyncio.wait_for(asyncio.gather(*listeners), 5) == [["Half ", "an answer"]] * 2
    result = await recorder.wait()
    assert (result.text, result.cut_short, result.failure) == ("Half an answer", "stopped", None)
    assert result.usage == Usage(900, 1, None, None)
    assert tutor.was_closed
    assert (generation.done, generation.cut_short, generation.failure) == (True, "stopped", None)


async def test_stopping_while_the_browser_is_at_work_answers_its_call_as_not_done():
    """The browser may never answer, and what is kept, and replayed to the
    model with the next question, has a result for every call."""
    generation, recorder = await _start(_Scripted(rounds=lambda _: ["Drawing. ", DRAW]))
    await _until(lambda: "c1" in generation.pending_calls)

    generation.stop()
    result = await recorder.wait()
    assert (result.text, result.cut_short) == ("Drawing. ", "stopped")
    assert result.parts is not None
    assert [part["type"] for part in result.parts] == ["text", "tool"]
    assert result.parts[1]["result"] == {"ok": False, "text": "Not done: the answer was stopped.", "images": [], "data": None}
    assert (await _hear(generation))[-1]["type"] == "tool_result", "and whoever listens is told so"
    assert not generation.deliver_result("c1", {"ok": True}), "a result that comes late has nowhere to go"


async def test_one_stopped_before_it_had_begun_asks_nobody_anything():
    tutor = _Scripted(rounds=lambda _: ["Hello."])
    generation, recorder = await _start(tutor)  # its task has not run yet
    generation.stop()
    result = await recorder.wait()
    assert (result.text, result.cut_short) == ("", "stopped")


async def test_stopping_twice_or_too_late_changes_nothing():
    generation, recorder = await _start(_Slow("Half"))
    await _until(lambda: len(generation.pieces) == 1)
    generation.stop()
    generation.stop()
    assert (await recorder.wait()).cut_short == "stopped"

    generation, recorder = await _start(_Scripted(rounds=lambda _: ["All of it."]))
    assert (await recorder.wait()).cut_short is None
    generation.stop()
    await asyncio.sleep(0)
    assert generation.cut_short is None


async def test_one_the_server_goes_away_from_while_it_is_being_written_down_is_whole():
    class Slowly(_Recorded):
        async def __call__(self, result: AnswerRecord) -> None:
            await asyncio.sleep(0.05)
            await super().__call__(result)

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations, recorder = Generations(_Scripted(rounds=lambda _: ["All of it."]), now=now), Slowly()
    generation = generations.claim(generations.start_with_tools(ASKED, recorder, None, None, [DRAWING], {}, pictures))
    assert generation is not None
    await _until(lambda: generation.done)
    await generations.interrupt()
    result: AnswerRecord = await recorder.wait()
    assert (result.text, result.cut_short, result.failure) == ("All of it.", None, None)


async def test_one_the_server_goes_away_from_is_interrupted_and_not_failed():
    """What a server that is shutting down does to every answer under way."""

    async def pictures(_: Any) -> list[dict[str, Any]]:
        return []

    generations, recorder = Generations(_Slow("Half"), now=now), _Recorded()
    generation = generations.claim(generations.start_with_tools(ASKED, recorder, None, None, [DRAWING], {}, pictures))
    assert generation is not None
    await _until(lambda: len(generation.pieces) == 1)
    await generations.interrupt()
    result: AnswerRecord = await recorder.wait()
    assert (result.text, result.cut_short, result.failure) == ("Half", "interrupted", None)


# -- the provider's stream -----------------------------------------------------------


@contextlib.asynccontextmanager
async def _claude_that_never_ends() -> AsyncIterator[tuple[str, asyncio.Event]]:
    """A server that streams words as Anthropic's does, for as long as somebody
    is reading: where it is, and an event for when they hung up."""
    hung_up = asyncio.Event()

    def frame(event: dict[str, Any]) -> bytes:
        data = f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode()
        return f"{len(data):x}\r\n".encode() + data + b"\r\n"

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        await reader.readuntil(b"\r\n\r\n")
        usage = {"input_tokens": 700, "output_tokens": 1}
        message = {"id": "m", "type": "message", "role": "assistant", "model": "claude", "content": [], "usage": usage}
        writer.write(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n")
        writer.write(frame({"type": "message_start", "message": {**message, "stop_reason": None, "stop_sequence": None}}))
        writer.write(frame({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}))
        with contextlib.suppress(ConnectionError):
            while not reader.at_eof():
                writer.write(frame({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "word "}}))
                await writer.drain()
                await asyncio.sleep(0.01)
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(reader.read(65536), 0.001)
        hung_up.set()
        writer.close()

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    try:
        yield f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}", hung_up
    finally:
        server.close()


async def test_the_provider_s_stream_is_closed(monkeypatch: pytest.MonkeyPatch):
    """Not only unread: an open stream goes on being written, and billed. Over
    a real connection, because that is what has to close."""
    async with _claude_that_never_ends() as (url, hung_up):
        monkeypatch.setattr(anthropic, "api_key", "k")
        monkeypatch.setattr(anthropic, "client", lambda: AsyncAnthropic(api_key="k", base_url=url))
        generation, recorder = await _start(Tutor(providers=(AnthropicProvider(),), fallback=None))
        await _until(lambda: len(generation.pieces) > 3)
        assert not hung_up.is_set()

        generation.stop()
        result = await recorder.wait()
        await asyncio.wait_for(hung_up.wait(), 2)
        assert result.text.startswith("word word ")
        assert result.usage is not None and result.usage.input_tokens == 700


# -- the routes ------------------------------------------------------------------------


async def test_a_student_is_not_shown_what_the_provider_said_went_wrong(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """An account out of credit reaches a whole class as this. The row keeps
    the provider's words, for whoever runs the site."""
    at = await subscribed(test_session, test_student, test_workspace)
    question, said = str(uuid4()), "Error code: 400 - {'error': {'message': 'Your credit balance is too low'}}"

    with _answer_with(_Scripted(rounds=lambda _: ["Half an answer", RuntimeError(said)])) as generations:
        asked = await test_client.post(f"{at}/chat", headers=[test_student_header], json={"message_id": question, "text": "?"})
        heard = await test_client.get(f"{at}/chat/stream", params={"token": asked.json()["token"]}, headers=[test_student_header])
        await _kept(generations)

    end = json.loads(heard.text.strip().split("\n\n")[-1].removeprefix("data: "))
    assert (end["text"], end["failure"]) == ("Half an answer", FAILED)
    [turn] = (await test_client.get(f"{at}/chat", headers=[test_student_header])).json()["turns"]
    assert (turn["answer"], turn["failure"]) == ("Half an answer", FAILED)
    [answer] = (await test_session.exec(select(ChatAnswer).where(ChatAnswer.message_id == UUID(question)))).all()
    assert answer.failure == said


async def test_stop_is_the_asker_s_and_the_transcript_says_so(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    test_admin_header: tuple[str, str],
):
    at = await subscribed(test_session, test_student, test_workspace)
    question = str(uuid4())

    async def stop(which: str, header: Any = test_student_header) -> int:
        return (await test_client.post(f"{at}/chat/{which}/stop", headers=[header])).status_code

    async def last_turn() -> dict[str, Any]:
        return (await test_client.get(f"{at}/chat", headers=[test_student_header])).json()["turns"][0]

    with _answer_with(tutor := _Slow(Usage(900, 1, None, None), "Half an answer")) as generations:
        asked = await test_client.post(f"{at}/chat", headers=[test_student_header], json={"message_id": question, "text": "?"})
        token = asked.json()["token"]
        turn = await last_turn()
        assert (turn["answer"], turn["token"]) == (None, token), "another tab finds where to hear it"
        listening = [
            asyncio.create_task(test_client.get(f"{at}/chat/stream", params={"token": token}, headers=[test_student_header]))
            for _ in range(2)
        ]
        await asyncio.sleep(0.05)
        assert await stop(str(uuid4())) == 404
        assert await stop(question, test_admin_header) in (401, 403, 404)
        assert not tutor.was_closed

        assert await stop(question) == 204
        for heard in await asyncio.wait_for(asyncio.gather(*listening), 5):
            end = json.loads(heard.text.strip().split("\n\n")[-1].removeprefix("data: "))
            assert (end["type"], end["text"], end["cut_short"], end["failure"]) == ("end", "Half an answer", "stopped", None)
        assert tutor.was_closed
        await _kept(generations)
        turn = await last_turn()
        assert (turn["answer"], turn["cut_short"], turn["failure"], turn["token"]) == ("Half an answer", "stopped", None, None)
        assert await stop(question) == 204, "again, once it is over"

    [answer] = (await test_session.exec(select(ChatAnswer).where(ChatAnswer.message_id == UUID(question)))).all()
    [usage] = (await test_session.exec(select(ChatUsage).where(ChatUsage.answer_id == answer.id))).all()
    assert usage.input_tokens == 900
