"""Questions and answers as they are kept: writing a question down, and
reading a person's transcript back for the page."""

from __future__ import annotations

from datetime import datetime
from typing import Mapping, Sequence, cast
from uuid import UUID

from sqlalchemy.dialects.postgresql import insert
from sqlmodel import col, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession

from database.sqlmodel_utils.associations import get_id, now
from wsfs.contract import ExecutionRecord, Occurrence
from wsfs.minted import minted_at
from wsfs.models import Entry, Execution

from . import kept
from .contract import UserQuery, ScreenFile, ScreenFileRecord, Choice, CardChoice, CutShort, SentRead, Transcript, Turn, describe_failure
from .conversation import read_answers
from .models import ChatAnswer, ChatQuestion, ChatAttachment, ChatChoice, ChatPrefill, ChatPrefillRead


class NotTheirs(Exception):
    """A question's id is already another question's: another person's, or in another workspace."""


async def only_what_is_here(session: AsyncSession, workspace_id: UUID, query: UserQuery) -> UserQuery:
    """The question without the files and runs the server does not hold.

    The person's screen can be ahead of the server: a run still on its way,
    or refused, or a file just made. The question is answered without it, not
    refused for naming it; and a run is only ever this workspace's.
    """
    entries = {file.entry for file in query.files_on_screen}
    runs = {run for file in query.files_on_screen for run in file.editor.execution_ids}
    if entries:
        entries = set((await session.exec(select(Entry.id).where(col(Entry.id).in_(entries)))).all())
    if runs:
        held = select(Execution.id).where(col(Execution.id).in_(runs), col(Execution.workspace_id) == workspace_id)
        runs = set((await session.exec(held)).all())
    files: list[ScreenFile] = []
    for file in query.files_on_screen:
        if file.entry not in entries:
            continue
        shown = [run for run in file.editor.execution_ids if run in runs]
        editor = file.editor.model_copy(update={"execution_ids": shown})
        files.append(file.model_copy(update={"editor": editor}))
    return query.model_copy(update={"files_on_screen": files})


async def has_question(session: AsyncSession, workspace_id: UUID, user_id: UUID, message_id: UUID) -> bool:
    """Whether this question is already here. Raises `NotTheirs` when the id
    is some other person's question, or was asked in another workspace.

    The same rule as everywhere else: a client whose connection dropped
    re-sends what it sent, and the second copy is answered rather than asked
    again -- which would cost a second generation and put two of the same
    question in the transcript.
    """
    existing = (
        await session.exec(
            select(ChatQuestion.workspace_id, ChatQuestion.user_id).where(col(ChatQuestion.id) == message_id)
        )
    ).first()
    if existing is not None and tuple(existing) != (workspace_id, user_id):
        raise NotTheirs
    return existing is not None


async def find_answer(session: AsyncSession, message_id: UUID) -> tuple[ChatAnswer, list[SentRead] | None] | None:
    """The answer kept for a question, if it has one, and what went with the
    question before the tutor saw it (`QueryReceipt.sent`)."""
    answer = (await read_answers(session, [message_id])).get(message_id)
    return None if answer is None else (answer, (await _sent(session, [message_id])).get(message_id))


def build_question_rows(
    workspace_id: UUID, user_id: UUID, query: UserQuery, behind: Mapping[str, UUID] | None = None
) -> list[ChatQuestion | ChatAttachment]:
    """The question and every file in front of the person, as rows, the
    question first: a row per file on screen and run its terminal showed,
    or one with no run, then one per tab behind. Boards and documents are
    files on screen like any other (`ChatAttachment`), and a file shown in
    two panels is one file. `behind` is the entry each tab behind names
    (`workspace.entries_by_path`); a tab it does not name is left out."""
    rows: list[ChatQuestion | ChatAttachment] = [
        ChatQuestion(
            id=query.message_id,
            workspace_id=workspace_id,
            user_id=user_id,
            snapshot=query.workspace_snapshot_id,
            text=query.text,
            utc_offset=query.offset,
            system=(query.system or "").strip() or None,
            context=(query.context or "").strip() or None,
        )
    ]
    focused = (query.focused_path or "").strip()
    entries: set[UUID] = set()
    for file in query.files_on_screen:
        if file.entry in entries:
            continue
        entries.add(file.entry)
        execution_ids = list(dict.fromkeys(file.editor.execution_ids)) or [None]
        rows.extend(
            ChatAttachment(
                message_id=query.message_id,
                entry_id=file.entry,
                execution_id=execution_id,
                editor=file.editor.kind,
                focused=file.path == focused,
                picture=file.editor.picture_sha256,
            )
            for execution_id in execution_ids
        )
    for path in dict.fromkeys(query.background_tab_paths):
        entry = (behind or {}).get(path)
        if entry is None or entry in entries:
            continue
        entries.add(entry)
        rows.append(ChatAttachment(message_id=query.message_id, entry_id=entry, focused=path == focused))
    return rows


async def read_transcript(
    session: AsyncSession,
    workspace_id: UUID,
    user_id: UUID,
    before: datetime | None,
    limit: int,
) -> Transcript:
    """This person's conversation here, newest first.

    Paged the same way the file history is, and for the same reason: a panel
    shows the last few and asks for more when somebody scrolls past them. The
    cursor is a time rather than an offset, so a question arriving while
    somebody is reading does not shift the page under them.
    """
    conditions = [
        col(ChatQuestion.workspace_id) == workspace_id,
        col(ChatQuestion.user_id) == user_id,
    ]
    if before is not None:
        conditions.append(col(ChatQuestion.timestamp) < before)

    rows = (
        await session.exec(
            select(ChatQuestion)
            .where(*conditions)
            .order_by(desc(col(ChatQuestion.timestamp)), desc(col(ChatQuestion.id)))
            .limit(limit + 1)
        )
    ).all()
    more = len(rows) > limit
    rows = list(rows[:limit])

    answers = await read_answers(session, [row.id for row in rows])
    screen_files = await _read_screen_files(session, [row.id for row in rows])
    choices = await _choices(session, [row.id for row in rows])
    sent = await _sent(session, [row.id for row in rows])

    return Transcript(
        turns=[
            Turn(
                message_id=row.id,
                at=Occurrence(
                    minted_at=minted_at(row.id),
                    offset=row.utc_offset,
                    accepted_at=row.timestamp,
                ),
                text=row.text,
                workspace_snapshot_id=row.snapshot,
                files_on_screen=screen_files.get(row.id, ([], []))[0],
                tabs_behind=screen_files.get(row.id, ([], []))[1],
                answer=None if row.id not in answers else answers[row.id].text,
                failure=None if row.id not in answers else describe_failure(answers[row.id].failure),
                cut_short=None if row.id not in answers else cast(CutShort | None, answers[row.id].cut_short),
                model=None if row.id not in answers else answers[row.id].model,
                thinking_level=(
                    None if row.id not in answers else answers[row.id].thinking_level
                ),
                parts=None if row.id not in answers else kept.unkeep(answers[row.id].parts, answers[row.id].text),
                choices=choices.get(row.id, {}),
                sent=sent.get(row.id),
            )
            for row in rows
        ],
        more=more,
    )


async def _sent(session: AsyncSession, messages: Sequence[UUID]) -> dict[UUID, list[SentRead]]:
    """What went with each of these questions, by question, for those whose
    answer kept its prefill (`ChatPrefillRead`): the rule's reads first,
    then a decider's, most probable first."""
    if not messages:
        return {}
    prefills = (
        await session.exec(
            select(ChatAnswer.message_id, ChatPrefill.id)
            .join(ChatPrefill, col(ChatPrefill.answer_id) == col(ChatAnswer.id))
            .where(col(ChatAnswer.message_id).in_(messages))
        )
    ).all()
    sent: dict[UUID, list[SentRead]] = {message_id: [] for message_id, _ in prefills}
    of_prefill = {prefill_id: message_id for message_id, prefill_id in prefills}
    if not of_prefill:
        return sent
    reads = (
        await session.exec(
            select(ChatPrefillRead)
            .where(col(ChatPrefillRead.prefill_id).in_(list(of_prefill)), col(ChatPrefillRead.sent))
            .order_by(desc(col(ChatPrefillRead.rule)), desc(col(ChatPrefillRead.probability)))
        )
    ).all()
    for one in reads:
        read = SentRead(entry=one.entry_id, execution=one.execution_id, picture=one.picture)
        if read not in sent[of_prefill[one.prefill_id]]:
            sent[of_prefill[one.prefill_id]].append(read)
    return sent


async def _choices(session: AsyncSession, messages: Sequence[UUID]) -> dict[UUID, dict[str, Choice]]:
    """What the person did with each change these questions' answers
    offered, by question and then by tool call. See `ChatChoice`."""
    if not messages:
        return {}
    rows = (
        await session.exec(select(ChatChoice).where(col(ChatChoice.message_id).in_(messages)))
    ).all()
    by_message: dict[UUID, dict[str, Choice]] = {}
    for row in rows:
        by_message.setdefault(row.message_id, {})[row.call] = cast(Choice, row.choice)
    return by_message


async def save_choice(session: AsyncSession, workspace_id: UUID, user_id: UUID, card_choice: CardChoice) -> bool:
    """Keep what the person did with a change the tutor offered them; False,
    keeping nothing, when the question is not theirs in this workspace.

    WHETHER OR NOT THE ANSWER IS WRITTEN YET: a card can be pressed while the
    answer it is in is still being given (`ChatChoice`).

    APPLIED STAYS APPLIED. Applying changed a file, and a dismissal after it
    -- from another tab, still showing the card -- does not change that back.
    Anything else replaces nothing: the first word on a card is its word, and
    saying it again (a resent request) is answered the same way.
    """
    asker = (
        await session.exec(
            select(ChatQuestion.user_id).where(
                col(ChatQuestion.id) == card_choice.message_id,
                col(ChatQuestion.workspace_id) == workspace_id,
            )
        )
    ).first()
    if asker != user_id:
        return False
    statement = insert(ChatChoice).values(
        id=get_id(),
        timestamp=now(),
        message_id=card_choice.message_id,
        call=card_choice.call,
        choice=card_choice.choice,
    )
    await session.exec(
        statement.on_conflict_do_update(
            index_elements=["message_id", "call"],
            set_={"choice": statement.excluded.choice, "timestamp": statement.excluded.timestamp},
            where=(statement.excluded.choice == "applied") & (col(ChatChoice.choice) != "applied"),
        )
    )
    await session.commit()
    return True


async def _read_screen_files(
    session: AsyncSession, messages: Sequence[UUID]
) -> dict[UUID, tuple[list[ScreenFileRecord], list[UUID]]]:
    """The files on screen with each of these questions, folded back into
    files, and the tabs behind them.

    Stored one row per file-and-run precisely so this can be asked by index;
    read back, the rows for one file become one `ScreenFileRecord` with its runs in
    it, which is the shape the panel drew them in. A row no editor showed
    is a tab behind (`ChatAttachment.editor`).
    """
    if not messages:
        return {}
    rows = (
        await session.exec(
            select(ChatAttachment).where(col(ChatAttachment.message_id).in_(messages))
        )
    ).all()
    runs = await _executions(
        session,
        [row.execution_id for row in rows if row.execution_id is not None],
    )

    by_message: dict[UUID, dict[UUID, ScreenFileRecord]] = {}
    behind: dict[UUID, list[UUID]] = {}
    for row in rows:
        if row.editor is None:
            behind.setdefault(row.message_id, []).append(row.entry_id)
            continue
        files = by_message.setdefault(row.message_id, {})
        record = files.setdefault(
            row.entry_id,
            ScreenFileRecord(entry=row.entry_id, editor=row.editor, focused=row.focused, picture=row.picture),
        )
        run = runs.get(row.execution_id) if row.execution_id is not None else None
        if run is not None:
            record.executions.append(run)
    return {
        message: (list(by_message.get(message, {}).values()), behind.get(message, []))
        for message in {*by_message, *behind}
    }


async def _executions(
    session: AsyncSession, execution_ids: Sequence[UUID]
) -> dict[UUID, ExecutionRecord]:
    if not execution_ids:
        return {}
    rows = (
        await session.exec(
            select(Execution).where(col(Execution.id).in_(set(execution_ids)))
        )
    ).all()
    return {
        row.id: ExecutionRecord(
            transaction=row.id,
            snapshot=row.snapshot,
            entry=row.entry_id,
            at=Occurrence(
                minted_at=minted_at(row.id),
                offset=row.utc_offset,
                accepted_at=row.timestamp,
            ),
            outputs=row.outputs,
            ok=row.ok,
        )
        for row in rows
    }
