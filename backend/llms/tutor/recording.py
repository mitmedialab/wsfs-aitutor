"""An answer, written down: while it is being given, and once it has ended.

ONE ROW, WHEN IT ENDS (`ChatAnswer`), with what it took and what it cost.
Until then the answer is in the process that is giving it (`Generation`), and
a process can die: a crash, a deploy that would not wait, a host that lost its
power. So about once a second what is new in it is kept in a table of its own
(`ChatSaidSoFar`), and the commit that writes the answer takes that out again.

WHAT A PROCESS LEAVES BEHIND, THE NEXT ONE WRITES DOWN AS IT STARTS
(`take_up_unfinished`): there is one process, so whatever is still in that
table is of an answer nobody is giving any more. It becomes an answer as far as
it had got, `interrupted`. The tutor is not asked to go on: it would be another
answer, and whoever asked may ask again if they still want one.

MORE IS NEVER WRITTEN OVER WITH LESS. What is taken up is written only where
there is no answer, and an answer written by the process that gave it, which
has all of it, takes the place of an `interrupted` one. That is for two
processes at once, which there should not be: one that starts while another is
still answering takes up what is not over.
"""

from __future__ import annotations

import asyncio
import dataclasses
import itertools
import logging
from collections.abc import Iterable, Sequence
from datetime import datetime
from typing import Any, cast
from uuid import UUID

from pydantic import TypeAdapter
from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.away import is_away
from database.sqlmodel_utils.associations import now
from routes.dependencies import authorize_workspace_access
from utils.storable import storable
from wsfs.backend import Backend

from . import kept, prefill
from . import workspace as workspace_kit
from .models import ChatAnswer, ChatPrefill, ChatPrefillRead, ChatQuestion, ChatSaidSoFar, ChatTiming, ChatUsage
from .generation import AnswerRecord, Generation, SoFar, parts_of
from .transcript import find_answer
from .tutor import Usage

logger = logging.getLogger(__name__)

_PREFILL = TypeAdapter(prefill.Record)

AGAIN_AFTER = (1, 2, 4, 8, 15, 30, 60)
"""Seconds between two tries at writing an answer while the database is away."""


@dataclasses.dataclass
class Recorder:
    """Writes the answer to one question down."""

    backend: Backend
    question: UUID
    workspace: UUID
    person: UUID
    snapshot: UUID | None
    """The workspace as it was when they asked."""
    prefilled: prefill.Record | None = None
    """What went with the question, once the tutor is briefed: kept with the answer."""

    async def begin(self, session: AsyncSession, model: str, thinking_level: str | None) -> None:
        """Say who is being asked, in the commit that writes the question: from
        then on it has an answer, or this. Anything here of an earlier try,
        whose answer never began, goes."""
        await _forget(session, self.question)
        session.add(ChatSaidSoFar(message_id=self.question, position=0, said={"model": model, "thinking_level": thinking_level}))

    async def save(self, at: int, so_far: SoFar) -> None:
        """Keep what is new: the answer's pieces from the index `at` on. Once
        more from the same index takes the first one's place, so a commit
        whose outcome was never heard may be tried again."""
        said = {
            "pieces": _pack(so_far.pieces),
            "first_ms": so_far.first_ms,
            "total_ms": so_far.total_ms,
            "usage": None if so_far.usage is None else dataclasses.asdict(so_far.usage),
        }
        if at == 0 and self.prefilled is not None:
            said["prefilled"] = _PREFILL.dump_python(self.prefilled, mode="json")
        row = {"said": storable(said), "timestamp": now()}
        async with self.backend.database.session() as session:
            await session.exec(
                insert(ChatSaidSoFar)
                .values(message_id=self.question, position=at + 1, **row)
                .on_conflict_do_update(index_elements=["message_id", "position"], set_=row)
            )
            await session.commit()

    async def record(self, result: AnswerRecord) -> None:
        """Write the answer down, once it has ended.

        A DATABASE THAT IS AWAY IS WAITED FOR (`AGAIN_AFTER`): it restarts in
        a few seconds, and an answer that ended in them would otherwise be in
        no transcript until the server started again."""
        for seconds in (*AGAIN_AFTER, None):
            try:
                return await self._record(result)
            except Exception as reason:
                if seconds is None or not is_away(reason):
                    raise
            await asyncio.sleep(seconds)

    async def _record(self, result: AnswerRecord) -> None:
        """IN A SESSION OF ITS OWN. The request's is long closed by the time
        an answer finishes, so this opens another."""
        async with self.backend.database.session() as session:
            written = (
                await session.exec(
                    select(ChatAnswer.id, ChatAnswer.cut_short).where(col(ChatAnswer.message_id) == self.question)
                )
            ).first()
            if written is not None and written[1] != "interrupted":
                return  # by the time before, whose commit was never heard of
            if written is not None:
                await _delete_answer(session, written[0])
            await self.write(session, result, now())
            await session.commit()

    async def write(self, session: AsyncSession, result: AnswerRecord, when: datetime) -> None:
        """The answer, and with it its timing and, when the provider counted,
        its usage, for the caller to commit AS ONE. The timing names the
        answer, so the answer has to exist for it to point at -- and a timing
        without its answer, or an answer whose timing was lost to a second
        failed write, is a study with a hole in it that nothing later can tell
        from a turn that simply was not measured. The id is minted in the row
        rather than by the database, so both are known here and neither has to
        be flushed before the other is built."""
        view = workspace_kit.TutorView(
            backend=self.backend,
            workspace_id=self.workspace,
            user_id=self.person,
            workspace_snapshot_id=self.snapshot,
            authorize=authorize_workspace_access,
        )
        answer = ChatAnswer(
            message_id=self.question,
            workspace_id=self.workspace,
            user_id=self.person,
            text=storable(result.text),
            model=result.model,
            thinking_level=result.thinking_level,
            failure=result.failure,
            cut_short=result.cut_short,
            # What a model writes, and what its tools give, is as free as what a client sends.
            parts=storable(await kept.keep(result.parts, view.find_saved_text)) if result.parts else None,
            timestamp=when,
        )
        session.add(answer)
        session.add(ChatTiming(answer_id=answer.id, first_ms=result.first_ms, total_ms=result.total_ms, timestamp=when))
        if result.usage is not None:
            session.add(ChatUsage(answer_id=answer.id, timestamp=when, **dataclasses.asdict(result.usage)))
        if (one := self.prefilled) is not None:
            kept_prefill = ChatPrefill(
                answer_id=answer.id,
                decider=one.decider,
                model=one.model,
                outcome=one.outcome,
                milliseconds=one.milliseconds,
                decision_milliseconds=one.decision_milliseconds,
                text_budget=one.text_budget,
                error=one.error,
                cost=one.cost,
                timestamp=when,
            )
            session.add(kept_prefill)
            session.add_all(
                ChatPrefillRead(
                    prefill_id=kept_prefill.id,
                    entry_id=read.entry,
                    execution_id=read.execution,
                    picture=read.picture,
                    rule=read.rule,
                    sent=read.sent,
                    probability=read.probability,
                )
                for read in prefill.kept_reads(one)
            )
        await _forget(session, self.question)


async def _delete_answer(session: AsyncSession, answer: UUID) -> None:
    """With what is kept of it, which holds it in place (`ON DELETE RESTRICT`)."""
    prefills = select(ChatPrefill.id).where(col(ChatPrefill.answer_id) == answer)
    await session.exec(delete(ChatPrefillRead).where(col(ChatPrefillRead.prefill_id).in_(prefills)))
    for kept_of_it in (ChatPrefill, ChatTiming, ChatUsage):
        await session.exec(delete(kept_of_it).where(col(kept_of_it.answer_id) == answer))
    await session.exec(delete(ChatAnswer).where(col(ChatAnswer.id) == answer))


async def _forget(session: AsyncSession, question: UUID) -> None:
    await session.exec(delete(ChatSaidSoFar).where(col(ChatSaidSoFar.message_id) == question))


def _pack(pieces: Sequence[str | dict[str, Any]]) -> list[str | dict[str, Any]]:
    """Pieces as they are kept while an answer is given: words joined, and of a
    tool event only what is kept of it in the end (`generation.parts_of`)."""
    packed: list[str | dict[str, Any]] = []
    for is_words, run in itertools.groupby((piece for piece in pieces if piece), lambda piece: isinstance(piece, str)):
        if is_words:
            packed.append("".join(cast(Iterable[str], run)))
        else:
            events = cast(Iterable[dict[str, Any]], run)
            packed.extend({key: value for key, value in event.items() if key not in ("input", "client")} for event in events)
    return packed


async def take_up_unfinished(backend: Backend) -> None:
    """Write down every answer the last process was giving when it went away.
    Called as the server starts, before it answers anybody. One that cannot be
    written is left for the next start, and keeps nobody else's from being."""
    async with backend.database.session() as session:
        questions = (await session.exec(select(col(ChatSaidSoFar.message_id)).distinct())).all()
    for question in questions:
        try:
            await _take_up(backend, question)
        except Exception as reason:  # noqa: BLE001 -- see above
            logger.error("An answer that was cut off is not written down yet: %s", getattr(reason, "orig", None) or type(reason).__name__)
    if questions:
        logger.warning("Answers cut off when the server last went away: %s", len(questions))


async def _take_up(backend: Backend, message_id: UUID) -> None:
    async with backend.database.session() as session:
        rows = (
            await session.exec(
                select(ChatSaidSoFar).where(col(ChatSaidSoFar.message_id) == message_id).order_by(col(ChatSaidSoFar.position))
            )
        ).all()
        if await find_answer(session, message_id) is not None:
            await _forget(session, message_id)
        elif rows:
            question = (await session.exec(select(ChatQuestion).where(col(ChatQuestion.id) == message_id))).one()
            said = {key: value for row in rows for key, value in row.said.items() if value is not None}
            prefilled = said.get("prefilled")
            recorder = Recorder(
                backend,
                message_id,
                question.workspace_id,
                question.user_id,
                question.snapshot,
                None if prefilled is None else _PREFILL.validate_python(prefilled),
            )
            generation = Generation(pieces=[piece for row in rows for piece in row.said.get("pieces", ())])
            await generation.refuse_unanswered("Not done: the answer was interrupted.")
            result = AnswerRecord(
                text=generation.text,
                failure=None,
                model=said["model"],
                thinking_level=said.get("thinking_level"),
                first_ms=said.get("first_ms"),
                total_ms=said.get("total_ms", 0),
                usage=None if said.get("usage") is None else Usage(**said["usage"]),
                parts=parts_of(generation.pieces),
                cut_short="interrupted",
            )
            await recorder.write(session, result, rows[-1].timestamp)
        await session.commit()
