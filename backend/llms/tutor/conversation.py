"""The conversation so far, as a question is put to the model: what was asked
and answered before, the calls and their results among it, then the question
(`build_prompt`)."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Any, Iterator, Sequence
from uuid import UUID

from sqlmodel import col, desc, func, select
from sqlmodel.ext.asyncio.session import AsyncSession

from . import kept
from .contract import UserQuery
from .models import ChatAnswer, ChatQuestion
from .tutor import ChatMessage, ChatToolCall, SYSTEM


async def _read_earlier_turns(
    session: AsyncSession,
    workspace_id: UUID,
    user_id: UUID,
    question: UUID,
    until: datetime,
) -> list[EarlierTurn]:
    """The conversation up to `question`, oldest first, and without it: one
    put to the tutor again, because its answer never began, is a row already.

    WHOSE conversation: this person's, in this workspace. Both, because a
    workspace can have more than one person in it and a tutor that answered
    somebody with a colleague's half-finished question would be reading out
    private work.

    NO FILES OR PICTURES. What a past turn contributes is what was said and
    what its tools did (`_replay`), not where the person was then
    (`screen.describe_screen`).
    """
    mine = (
        col(ChatQuestion.workspace_id) == workspace_id,
        col(ChatQuestion.user_id) == user_id,
        col(ChatQuestion.id) != question,
        col(ChatQuestion.timestamp) < until,
    )
    total = (
        await session.exec(select(func.count()).select_from(ChatQuestion).where(*mine))
    ).one()
    rows = (
        await session.exec(
            select(ChatQuestion)
            .where(*mine)
            .order_by(desc(col(ChatQuestion.timestamp)))
            .limit(count_turns_kept(total))
        )
    ).all()
    answers = await read_answers(session, [row.id for row in rows])
    turns: list[EarlierTurn] = []
    for row in reversed(rows):
        answer = answers.get(row.id)
        turns.append(
            EarlierTurn(
                question=row.text,
                answer=answer.text if answer is not None else None,
                parts=kept.unkeep(answer.parts, answer.text) if answer is not None else None,
            )
        )
    return turns


@dataclass(frozen=True)
class EarlierTurn:
    """One earlier question and what was answered, as `_read_earlier_turns` reads them."""

    question: str
    answer: str | None
    """Its words, or None if it never finished."""
    parts: list[dict[str, Any]] | None = None
    """The answer in order, when it used tools. See `ChatAnswer.parts`."""


def _replay(turns: Sequence[EarlierTurn], question: ChatMessage) -> list[ChatMessage]:
    """The earlier turns and then `question`, as the model is given them.

    AN ANSWER THAT USED TOOLS IS REPLAYED AS IT HAPPENED: its words, its
    calls, and what each call gave back (`_replay_answer`). Its words alone would
    teach the model the wrong thing. A tutor shown its own "Done -- retries is
    now 5" with no call before it learns that saying so is how a change is
    made. One model did exactly that for every edit after its second, while
    the same question with no history behind it made the call every time.
    See `test_an_answer_that_used_tools_is_replayed_with_its_calls`.
    """
    messages: list[ChatMessage] = []
    call_numbers = iter(range(1, 1_000_000))
    for turn in turns:
        messages.append(ChatMessage(role="user", text=turn.question))
        # One stopped before it said a word may have changed a file already.
        if turn.answer is not None and (turn.answer.strip() or turn.parts):
            messages.extend(_replay_answer(turn.answer, turn.parts, call_numbers))
    messages.append(question)
    return messages


REPLAYED_RESULT = 1_500
"""How much of an earlier call's result is replayed, in characters.

Enough to say what the call did (`set tracks[1].steps[4]: done`), the start of
a file it read, or the error it hit. Not the whole of it, because results are
big and stale: an edit's result ends with the whole document as it was then,
and every question after it would carry that again. The model can call the
tool again for the document as it is now."""


def _replay_answer(answer: str, parts: list[dict[str, Any]] | None, call_numbers: Iterator[int]) -> list[ChatMessage]:
    """One earlier answer: an assistant line for each stretch of words with
    the calls that followed it, and a `tool` line for each call's result.

    THE IDS ARE NEW, numbered through the conversation, because the ones
    recorded are each provider's own and need not be unique across answers
    or acceptable to another (Gemini's `read_file:0` is not a valid Anthropic
    id). PICTURES ARE NOT REPLAYED; the result says there was one. NOR ARE
    BLANK WORDS, the line breaks a model says between two calls: Anthropic
    refuses the whole request for them."""
    if not parts:
        return [ChatMessage(role="assistant", text=answer)]
    messages: list[ChatMessage] = []
    words = ""
    calls: list[ChatToolCall] = []
    results: list[ChatMessage] = []
    for part in parts:
        if part.get("type") == "tool":
            call = ChatToolCall(
                id=f"earlier_{next(call_numbers)}",
                name=str(part.get("name", "")),
                input=dict(part.get("input") or {}),
            )
            calls.append(call)
            results.append(_replay_result(call.id, part.get("result") or {}))
            continue
        if calls:
            messages.append(ChatMessage(role="assistant", text=words if words.strip() else "", calls=tuple(calls)))
            messages.extend(results)
            words, calls, results = "", [], []
        words += str(part.get("text", ""))
    if words.strip() or calls:
        messages.append(ChatMessage(role="assistant", text=words if words.strip() else "", calls=tuple(calls)))
        messages.extend(results)
    return messages


def _replay_result(call: str, result: dict[str, Any]) -> ChatMessage:
    ok = bool(result.get("ok", True))
    text = str(result.get("text") or ("done" if ok else "failed"))
    if len(text) > REPLAYED_RESULT:
        text = text[:REPLAYED_RESULT] + "…(cut: this is what it said then)"
    if result.get("by_reference"):
        text += "\n(The rest of what it said then is not kept: read it again for what is there now.)"
    pictures = len(result.get("images") or [])
    if pictures:
        text += f"\n({pictures} picture{'s' if pictures > 1 else ''} with this, not kept)"
    return ChatMessage(role="tool", text=text, call_id=call, is_error=not ok)


TURNS_KEPT = 20
"""How far back a question can see, at the least.

A limit rather than the whole transcript, because context is paid for by the
token and a conversation has no natural end. Twenty turns is a long tutoring
session and still a small prompt, since only the current turn says where the
person is.
"""

TURNS_DROPPED_AT_ONCE = 10
"""How many of the oldest turns go at a time once there are too many.

IN A BLOCK RATHER THAN ONE PER QUESTION, for the provider's cache. What a
question carries is read back at a fraction of the price when it begins
exactly as the last one did; a window that slid by one would begin differently
every time and never be read back. So the start stays put for this many
questions, then jumps, and the conversation carried runs between
`TURNS_KEPT` and the two added together.
"""


def count_turns_kept(total: int) -> int:
    """How many of `total` earlier turns a question carries. See above."""
    if total <= TURNS_KEPT:
        return total
    return total - (total - TURNS_KEPT) // TURNS_DROPPED_AT_ONCE * TURNS_DROPPED_AT_ONCE


async def read_answers(
    session: AsyncSession, messages: Sequence[UUID]
) -> dict[UUID, ChatAnswer]:
    if not messages:
        return {}
    rows = (
        await session.exec(
            select(ChatAnswer).where(col(ChatAnswer.message_id).in_(messages))
        )
    ).all()
    return {row.message_id: row for row in rows}


async def build_prompt(
    session: AsyncSession,
    workspace_id: UUID,
    user_id: UUID,
    query: UserQuery,
    until: datetime,
) -> list[ChatMessage]:
    """The conversation, in the order the model is given it: what every
    tutor is, the earlier turns, and the question with its `context`.

    THE CALLER'S SYSTEM MESSAGE, IF IT SENT ONE, goes after this package's and
    before the conversation. After, because `SYSTEM` says what a tutor is and
    the caller's says what this particular one is teaching -- the narrower of
    two instructions is the one that should be read last. Before the turns,
    because instructions that arrive halfway through a conversation read as
    something somebody said in it.

    NOT WHERE THE PERSON IS. Their files, what is on screen and the rest go with
    the question from the one place that decides what goes up front
    (`screen.build_up_front_context`), added by `briefing.brief_tutor`.
    """
    context = (query.context or "").strip()
    question = "\n\n".join(part for part in (query.text, context) if part)
    caller_system = (query.system or "").strip()
    return [
        ChatMessage(role="system", text=SYSTEM),
        *([ChatMessage(role="system", text=caller_system)] if caller_system else []),
        *_replay(
            await _read_earlier_turns(session, workspace_id, user_id, query.message_id, until),
            ChatMessage(role="user", text=question),
        ),
    ]
