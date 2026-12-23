"""The tutor's routes: asking, hearing, the transcript, and what was done with
the changes it offered.

Included beside the file system's router and at the same prefix, so every URL
is the one it was when these lived in `wsfs/main.py`. The file system is reached
only through `wsfs.backend.get_backend`: a question carries snapshots of the
workspace, and a board's picture is one of its blobs. Nothing in `wsfs` imports
from here.

The rows these routes write (`chat_*`) are this package's own, in `models.py`.
"""

from __future__ import annotations

import functools
from collections.abc import AsyncIterator
from datetime import datetime
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi import Path as APIPath
from fastapi.responses import JSONResponse, StreamingResponse
from sqlmodel import col, select

import mode
from database.sqlmodel_utils.associations import now
from routes import roles
from routes.dependencies import authorize_workspace_access
from routes.workspace import starter_files
from routes.tutor_settings import (
    NOT_A_MEMBER,
    UNAVAILABLE,
    answers,
    level_for,
    require_model,
    thinking_for,
    tutor_settings_of,
)
from utils.storable import storable
from wsfs.backend import Backend, backend_dependency
from wsfs.main import format_event

from . import briefing, kept, prefill, screen
from . import workspace as workspace_kit
from . import tutor as tutoring
from .contract import (
    AnswerEvent,
    QueryReceipt,
    UserQuery,
    CardChoice,
    ToolAnswer,
    Transcript,
)
from .models import ChatAnswer, ChatAttachment, ChatPrefill, ChatPrefillRead, ChatQuestion, ChatTiming, ChatUsage


NOT_CONFIGURED = (
    "The tutor isn't set up on this server yet: it needs an API key for one"
    " model provider (see `.env.example`)."
)
"""What a question gets when no provider has a key. The rest of the app works."""


@functools.cache
def get_generations() -> tutoring.Generations:
    """The tutor and the generations it has under way: one per process.

    BUILT ON FIRST USE, and imported there too. `llm` builds the provider
    clients, which want their keys, and nothing that only describes these
    routes (`generate.py`) or merely imports them should need any.
    """
    from .deployed import TUTOR

    return tutoring.Generations(TUTOR, now)


async def prefill_dependency() -> prefill.Settings:
    """How this deployment prefills a question (`deployed.PREFILL`), read on
    first use for the reason `get_generations` is. A dependency, so an
    evaluation can compare deciders (`evals/runner.py`)."""
    from .deployed import PREFILL

    return PREFILL


async def generations_dependency() -> tutoring.Generations:
    """`get_generations`, as the routes' dependency: a coroutine, so FastAPI
    calls it on the event loop rather than in a worker thread."""
    return get_generations()


router = APIRouter(prefix="/wsfs")


async def may_instruct(session: Any, user: UUID, course_id: UUID | None) -> bool:
    """Whether `user` may put standing instructions (`UserQuery.system`) ahead
    of a question in this course: its staff, a platform admin, or anybody on
    a development server. A student may not: their instructions would be said
    to the model as the system, above the course's own."""
    if mode.dev_mode:
        return True
    if course_id is None:
        return await roles.is_platform_admin(session, user)
    return await roles.may_administer_course(session, user, course_id)


# -- the tutor ---------------------------------------------------------------------


@router.post("/workspaces/{workspace_id}/chat")
async def ask(
    workspace_id: Annotated[UUID, APIPath()],
    query: UserQuery,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
    generations: tutoring.Generations = Depends(generations_dependency),
    prefilling: prefill.Settings = Depends(prefill_dependency),
) -> QueryReceipt:
    """Put a question to the tutor, and say where to hear the answer.

    TWO CALLS, NOT ONE. Answering takes seconds and a request should not,
    so this records the question, starts the work and returns -- and the
    stream below attaches to work that is already under way. A client that
    never attaches changes nothing: the answer is written down when it
    finishes, because a person who asks and closes the tab has still
    asked.

    ASKING TWICE IS ANSWERED ONCE. The message id is the client's, so a
    retried request finds its own question already here. It still gets a
    token, because the reason to retry is usually that the first answer
    never arrived.

    A MODEL AND A LEVEL ARE CHECKED BEFORE ANYTHING IS WRITTEN. Neither
    is rounded to something workable: a name the tutor does not offer is a
    bad request and is answered as one, ahead of the question row, so a
    typo does not leave a turn in somebody's transcript that was never put
    to anybody.

    REFUSED HERE, CLAMPED IN THE PANEL, and the split is the point. The
    models route says which levels each model has, so a panel draws only
    those and a person cannot pick a level that does not exist; a level
    arriving from a course configuration -- which nobody is looking at,
    and which may name `off` for a model that has no `off` -- is moved to
    the nearest one there BEFORE it is sent. What reaches here is
    therefore always somebody's actual choice, and a wrong one is worth
    saying out loud rather than quietly answering differently.
    """
    # A server with no model provider's key offers nothing, so every name and
    # level would be refused here; it answers instead, saying why (below).
    is_configured = getattr(generations.tutor, "is_configured", True)
    catalog = generations.tutor
    async with backend.database.session() as session:
        settings = await tutor_settings_of(session, workspace_id, catalog)
        if settings is None:
            raise HTTPException(404, "no such workspace")
        """THE MODEL AND ITS LEVELS ARE THE COURSE'S (`routes/tutor_settings.py`).
        A question may name another model only when the asker may choose one
        -- staff trying models out -- and a level only of those offered."""
        model = (
            await require_model(session, user, settings, query.model, catalog)
            if is_configured
            else query.model
        )
        member = await answers(session, user, settings)
        if query.system is not None and not await may_instruct(session, user, settings.course_id):
            raise HTTPException(
                403,
                "Only course staff may send standing instructions (`system`) with a question; "
                "how the tutor teaches is the course's TUTOR.md.",
            )
    levels = thinking_for(settings, model, catalog) if model is not None else ()
    if is_configured and query.thinking_level is not None and query.thinking_level not in levels:
        raise HTTPException(
            422,
            f"no such thinking level for"
            f" {model}:"
            f" {query.thinking_level}."
            + (
                f" Offered: {', '.join(levels)}"
                if levels
                else " It offers no choice of level."
            ),
        )
    thinking_level = (
        level_for(settings, model, query.thinking_level, catalog)
        if is_configured and model is not None
        else query.thinking_level
    )

    async with backend.database.session() as session:
        query = await tutoring.only_what_is_here(session, workspace_id, query)
        conversation = await tutoring.prompt(session, workspace_id, user, query, until=now())
        starter_metadata = (
            await starter_files.metadata_in_work(session, workspace_id)
            if any(file.editor.kind == "code" for file in query.files_on_screen)
            else None
        )
        try:
            is_asked = await tutoring.has_question(session, workspace_id, user, query.message_id)
        except tutoring.NotTheirs:
            raise HTTPException(409, "that message id is another question's") from None
        if not is_asked:
            behind = await workspace_kit.entries_by_path(
                session, backend.schema, workspace_id, query.background_tab_paths
            )
            question, *screen_files = tutoring.build_question_rows(workspace_id, user, query, behind)
            # The question first, on its own: its files name it, and with no
            # relationship between them the ORM orders one flush's inserts
            # by class name, not by foreign key.
            session.add(question)
            await session.flush()
            session.add_all(screen_files)
            await session.commit()

    prefilled: list[prefill.Record] = []
    """What went with the question, once the tutor is briefed: kept with the answer."""

    async def record(result: tutoring.AnswerRecord) -> None:
        """Written in a session of its own.

        The request's is long closed by the time an answer finishes -- that
        is the whole shape of this -- so the generation opens its own.

        ONE COMMIT for the answer, its timing and, when the provider
        counted, its usage. The timing names the answer, so the answer
        has to exist for it to point at -- and a timing without its answer,
        or an answer whose timing was lost to a second failed write, is a
        study with a hole in it that nothing later can tell from a turn
        that simply was not measured. The id is minted in the row rather
        than by the database, so both are known here and neither has to be
        flushed before the other is built.
        """
        view = workspace_kit.TutorView(
            backend=backend,
            workspace_id=workspace_id,
            user_id=user,
            workspace_snapshot_id=query.workspace_snapshot_id,
            authorize=authorize_workspace_access,
        )
        # What a model writes, and what its tools give, is as free as what a client sends.
        parts = storable(await kept.keep(result.parts, view.find_saved_text)) if result.parts else None
        async with backend.database.session() as answer_session:
            answer = ChatAnswer(
                message_id=query.message_id,
                workspace_id=workspace_id,
                user_id=user,
                text=storable(result.text),
                model=result.model,
                thinking_level=result.thinking_level,
                failure=result.failure,
                parts=parts,
            )
            answer_session.add(answer)
            answer_session.add(
                ChatTiming(
                    answer_id=answer.id,
                    first_ms=result.first_ms,
                    total_ms=result.total_ms,
                )
            )
            if result.usage is not None:
                answer_session.add(
                    ChatUsage(
                        answer_id=answer.id,
                        input_tokens=result.usage.input_tokens,
                        output_tokens=result.usage.output_tokens,
                        cache_read_tokens=result.usage.cache_read_tokens,
                        cache_write_tokens=result.usage.cache_write_tokens,
                    )
                )
            for one in prefilled:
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
                )
                answer_session.add(kept_prefill)
                answer_session.add_all(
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
            await answer_session.commit()

    # Asked (user, workspace) before each question. A string is a refusal to
    # show the student instead of an answer; None lets the question through.
    # A server with no model provider's key refuses every question, saying so.
    # Somebody from outside the course has no chat on their page (`tutor`
    # false on the workspace's load), so `NOT_A_MEMBER` is the backstop for
    # a question sent anyway.
    refusal = (
        NOT_CONFIGURED
        if not is_configured
        else UNAVAILABLE
        if not settings.enabled
        else NOT_A_MEMBER
        if not member
        else None
    )
    if refusal:
        return QueryReceipt(
            message_id=query.message_id,
            token=generations.answer_with(refusal, record),
        )

    if not hasattr(generations.tutor, "converse"):
        """A TUTOR THAT CANNOT USE TOOLS answers in words alone, from what
        was asked: where the person is goes with the tools that read it
        (`briefing.py`). Every tutor in `llm.py` can use them; a stand-in in
        a test may not."""
        return QueryReceipt(
            message_id=query.message_id,
            token=generations.start(
                conversation,
                record,
                model,
                cast(Any, thinking_level),
            ),
        )

    """ONE TUTOR (`briefing.py`): the same for every question, given the kits
    what is on screen calls for, and set up as the course and the activity say."""
    tutor_briefing = await briefing.brief_tutor(
        backend, conversation, query, user, workspace_id, settings, starter_metadata, prefilling
    )
    prefilled.append(tutor_briefing.prefilled)

    return QueryReceipt(
        message_id=query.message_id,
        sent=prefill.sent_reads(tutor_briefing.prefilled),
        token=generations.start_with_tools(
            tutor_briefing.conversation,
            record,
            model,
            cast(Any, thinking_level),
            tutor_briefing.tools,
            tutor_briefing.server,
            tutor_briefing.pictures,
            tutor_briefing.preparers,
        ),
    )


@router.post("/workspaces/{workspace_id}/chat/tools")
async def post_tool_answer(
    workspace_id: Annotated[UUID, APIPath()],
    token: str,
    call: str,
    answer: ToolAnswer,
    _: UUID = Depends(authorize_workspace_access),
    generations: tutoring.Generations = Depends(generations_dependency),
) -> Response:
    """The browser, reporting on a tool the tutor asked it to use."""
    generation = generations.claim(token)
    if generation is None or not generation.deliver_result(call, answer.model_dump()):
        raise HTTPException(404, "nothing is waiting for that")
    return JSONResponse({"ok": True})


@router.post("/workspaces/{workspace_id}/chat/choices", status_code=204)
async def record_choice(
    workspace_id: Annotated[UUID, APIPath()],
    card_choice: CardChoice,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Response:
    """The person applied, or dismissed, a change the tutor offered them.

    Kept so the card reads back as it was left (`Turn.choices`). 404 for a
    question that is not theirs in this workspace: a transcript is its
    asker's own. Saying it again is answered the same way, so a client may
    resend it.
    """
    async with backend.database.session() as session:
        if not await tutoring.record_choice(session, workspace_id, user, card_choice):
            raise HTTPException(404, "no such question")
    return Response(status_code=204)


@router.get(
    "/workspaces/{workspace_id}/chat/stream",
    response_class=StreamingResponse,
    responses={
        200: {
            "model": AnswerEvent,
            "content": {"text/event-stream": {}},
            "description": (
                "One `data:` line per delta, then one saying it ended."
                " Declared so a client can be generated against it."
            ),
        }
    },
)
async def hear(
    workspace_id: Annotated[UUID, APIPath()],
    token: str,
    _: UUID = Depends(authorize_workspace_access),
    generations: tutoring.Generations = Depends(generations_dependency),
) -> StreamingResponse:
    """The answer, as it is written.

    The token names a generation running in this process rather than a
    durable fact, so it is not spent by being read: a page that reloaded
    mid-answer picks the same one up again. What retires it is the answer
    being old, not somebody having heard it.
    """
    generation = generations.claim(token)
    if generation is None:
        raise HTTPException(404, "nothing is being answered under that token")

    async def stream_events() -> AsyncIterator[str]:
        async for delta in generation.follow():
            if isinstance(delta, dict):
                yield format_event(
                    AnswerEvent(type=delta["type"], tool=delta).model_dump(mode="json")
                )
                continue
            yield format_event(AnswerEvent(type="delta", delta=delta).model_dump(mode="json"))
        yield format_event(
            AnswerEvent(
                type="end",
                text=generation.text,
                failure=generation.failure,
            ).model_dump(mode="json")
        )

    return StreamingResponse(
        stream_events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/workspaces/{workspace_id}/chat")
async def read_conversation(
    workspace_id: Annotated[UUID, APIPath()],
    before: datetime | None = None,
    limit: int = 10,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> Transcript:
    """This person's conversation here, newest first.

    Scoped to the caller as well as the workspace: a workspace can have
    more than one person in it, and what somebody asked a tutor is theirs.
    """
    async with backend.database.session() as session:
        return await tutoring.transcript(
            session,
            workspace_id,
            user,
            before,
            max(1, min(limit, 100)),
        )




@router.get("/workspaces/{workspace_id}/chat/{message_id}/sent")
async def read_sent_again(
    workspace_id: Annotated[UUID, APIPath()],
    message_id: Annotated[UUID, APIPath()],
    entry: UUID,
    execution: UUID | None = None,
    picture: bool = False,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> ToolAnswer:
    """What one read that went with a question gave the tutor
    (`Turn.sent`), made again at the snapshot it was asked at, as the
    tutor's own tool made it: for the panel to show exactly what the tutor
    was given (`screen.read_sent_again`).

    ONLY THE ASKER'S, as the conversation is: a question somebody else asked
    is answered as no such question."""
    async with backend.database.session() as session:
        question = (
            await session.exec(
                select(ChatQuestion).where(
                    col(ChatQuestion.id) == message_id,
                    col(ChatQuestion.workspace_id) == workspace_id,
                    col(ChatQuestion.user_id) == user,
                )
            )
        ).first()
        if question is None:
            raise HTTPException(404, "no such question")
        shown = (
            await session.exec(
                select(ChatAttachment.entry_id, ChatAttachment.editor, ChatAttachment.picture).where(
                    col(ChatAttachment.message_id) == message_id
                )
            )
        ).all()
    view = workspace_kit.TutorView(
        backend=backend,
        workspace_id=workspace_id,
        user_id=user,
        workspace_snapshot_id=question.snapshot,
        authorize=authorize_workspace_access,
        asked_at=question.timestamp,
    )
    answer = await screen.read_sent_again(view, list(shown), entry, execution, picture)
    return ToolAnswer.model_validate({**answer, "text": str(answer.get("text") or "")[:32_000]})


@router.get("/workspaces/{workspace_id}/chat/{message_id}/tools/{call}")
async def read_tool_again(
    workspace_id: Annotated[UUID, APIPath()],
    message_id: Annotated[UUID, APIPath()],
    call: Annotated[str, APIPath()],
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
) -> ToolAnswer:
    """What one of the tutor's own reads gave it, while answering the
    question `message_id`: made again, as the tool made it, when it was kept
    by reference (`kept.py`) -- a file at the question's snapshot, one of the
    tutor's other files at the version it read, the runs it read -- and as it
    was kept otherwise. For the panel to show exactly what the tutor saw.

    ONLY THE ASKER'S, as the conversation is: a question somebody else asked
    is answered as no such question."""
    async with backend.database.session() as session:
        found = (
            await session.exec(
                select(ChatQuestion, ChatAnswer)
                .join(ChatAnswer, col(ChatAnswer.message_id) == col(ChatQuestion.id))
                .where(
                    col(ChatQuestion.id) == message_id,
                    col(ChatQuestion.workspace_id) == workspace_id,
                    col(ChatQuestion.user_id) == user,
                )
            )
        ).first()
        if found is None:
            raise HTTPException(404, "no such question")
        question, answer = found
        part = next(
            (one for one in answer.parts or [] if one.get("type") == "tool" and one.get("id") == call),
            None,
        )
        if part is None:
            raise HTTPException(404, "no such call")
        result = dict(part.get("result") or {})
        if not result.get("by_reference"):
            return ToolAnswer.model_validate(result)
    view = workspace_kit.TutorView(
        backend=backend,
        workspace_id=workspace_id,
        user_id=user,
        workspace_snapshot_id=question.snapshot,
        authorize=authorize_workspace_access,
        asked_at=question.timestamp,
    )
    data = result["data"]
    if part["name"] == "read_run_output":
        again = await view.read_runs_again([UUID(one) for one in data["execution_ids"]])
    elif "tail" in result:  # a version of a file, with words around it (`kept.keep`)
        version = UUID(data["version"])
        body = (await view.texts_of(UUID(data["entry"]), [version])).get(version)
        if body is None:
            raise HTTPException(404, "that version of the file could not be read")
        again = {**result, "text": result["head"] + body[: data["length"]] + result["tail"]}
    else:
        again = await view.read_file_again(part["input"], result["head"], UUID(data["entry"]), UUID(data["version"]))
    return ToolAnswer.model_validate({**again, "text": str(again.get("text") or "")[:32_000]})
