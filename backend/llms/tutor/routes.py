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
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Response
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
from wsfs.backend import Backend, backend_dependency, get_backend
from wsfs.main import HEARTBEAT, RELEASE_SECONDS, format_event

from . import briefing, limits, prefill, recording, screen
from . import workspace as workspace_kit
from .conversation import build_prompt
from .generations import Generations, Place, name_conversation
from .transcript import NotTheirs, build_question_rows, find_answer, has_question, only_what_is_here, read_transcript, save_choice
from .contract import (
    AnswerEvent,
    QueryReceipt,
    UserQuery,
    CardChoice,
    ToolAnswer,
    Transcript,
    describe_failure,
)
from .models import ChatAnswer, ChatAttachment, ChatQuestion


NOT_CONFIGURED = (
    "The tutor isn't set up on this server yet: it needs an API key for one"
    " model provider (see `.env.example`)."
)
"""What a question gets when no provider has a key. The rest of the app works."""


@functools.cache
def get_generations() -> Generations:
    """The tutor and the generations it has under way: one per process.

    BUILT ON FIRST USE, and imported there too. `llm` builds the provider
    clients, which want their keys, and nothing that only describes these
    routes (`generate_client.py`) or merely imports them should need any.
    """
    from .deployed import LIMITS, TUTOR

    return Generations(TUTOR, now, limits=LIMITS)


async def prefill_dependency() -> prefill.Settings:
    """How this deployment prefills a question (`deployed.PREFILL`), read on
    first use for the reason `get_generations` is. A dependency, so an
    evaluation can compare deciders (`evals/runner.py`)."""
    from .deployed import PREFILL

    return PREFILL


async def generations_dependency() -> Generations:
    """`get_generations`, as the routes' dependency: a coroutine, so FastAPI
    calls it on the event loop rather than in a worker thread."""
    return get_generations()


HEARTBEAT_SECONDS = 5.0
"""How long an answer's stream may say nothing. A third of what the page waits
(`hearingWatchdogMs` in `frontend/src/lib/wsfs/transport.ts`)."""

NOT_THEIRS = "that message id is another question's"


async def place_dependency(
    workspace_id: Annotated[UUID, APIPath()],
    query: UserQuery,
    user: UUID = Depends(authorize_workspace_access),
    generations: Generations = Depends(generations_dependency),
) -> AsyncIterator[Place]:
    """The question's place among those in hand (`Generations.hold`). For one
    that is in hand already -- the same request sent again -- that place, once
    its answer has begun; if the first request came to nothing, a new one."""
    place = Place(query.message_id, workspace_id, user)
    while (first := generations.hold(place)) is not place:
        if (first.workspace, first.person) != (workspace_id, user):
            raise HTTPException(409, NOT_THEIRS)
        await first.settled.wait()
        if first.answer is not None:
            yield first
            return
    try:
        yield place
    finally:
        generations.settle(place)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Write down what the last process was in the middle of saying, before
    anybody can ask for it; and at the end, what this one is.

    HERE, NOT LEFT TO THE LOOP, which cancels what is still running when it
    closes: uvicorn ends the process by the signal it was sent before it gets
    there, unless the process is a container's first."""
    await recording.take_up_unfinished(get_backend())
    yield
    if get_generations.cache_info().currsize:
        await get_generations().interrupt()


router = APIRouter(prefix="/wsfs", lifespan=lifespan)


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
    generations: Generations = Depends(generations_dependency),
    prefilling: prefill.Settings = Depends(prefill_dependency),
    place: Place = Depends(place_dependency),
) -> QueryReceipt:
    """Put a question to the tutor, and say where to hear the answer.

    TWO CALLS, NOT ONE. Answering takes seconds and a request should not,
    so this records the question, starts the work and returns -- and the
    stream below attaches to work that is already under way. A client that
    never attaches changes nothing: the answer is written down when it
    finishes, because a person who asks and closes the tab has still
    asked.

    ASKING TWICE IS ANSWERED ONCE. The message id is the client's, so a
    request sent again finds its own question already here: its answer being
    given, or a moment ago (`Place`), or written down. It gets a token to that
    answer, because the reason to send it again is usually that the first
    receipt never arrived, and the tutor is not asked again. Only a question
    whose answer never began, or was lost before it was written, is put to
    the tutor as if for the first time.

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

    SO IS WHAT IT MAY SPEND (`limits.py`): a person asking too many at once,
    too many an hour or too much a day is told so with a 429.
    """
    if place.answer is not None:
        return place.receipt
    async with backend.database.session() as session:
        try:
            is_asked = await has_question(session, workspace_id, user, query.message_id)
        except NotTheirs:
            raise HTTPException(409, NOT_THEIRS) from None
        if is_asked and (answered := await find_answer(session, query.message_id)):
            answer, place.sent = answered
            generations.give_again(answer, place)
            return place.receipt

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

    # ONLY WHAT WOULD COST SOMETHING IS LIMITED, and before it is written. The
    # place first: it is taken without waiting on anything, so questions sent
    # all at once are counted one by one.
    if refusal is None and not generations.take(place):
        raise HTTPException(429, limits.say_too_many_at_once(generations.limits))

    async with backend.database.session() as session:
        if refusal is None and not is_asked:
            passed = await limits.find_passed(session, generations.limits, user, now())
            if passed is not None:
                raise HTTPException(429, passed)
        query = await only_what_is_here(session, workspace_id, query)
        conversation = await build_prompt(session, workspace_id, user, query, until=now())
        starter_metadata = (
            await starter_files.metadata_in_work(session, workspace_id)
            if any(file.editor.kind == "code" for file in query.files_on_screen)
            else None
        )
        if not is_asked:
            behind = await workspace_kit.entries_by_path(
                session, backend.schema, workspace_id, query.background_tab_paths
            )
            question, *screen_files = build_question_rows(workspace_id, user, query, behind)
            # The question first, on its own: its files name it, and with no
            # relationship between them the ORM orders one flush's inserts
            # by class name, not by foreign key.
            session.add(question)
            await session.flush()
            session.add_all(screen_files)
        recorder = recording.Recorder(backend, query.message_id, workspace_id, user, query.workspace_snapshot_id)
        await recorder.begin(
            session, model or generations.model, thinking_level or generations.find_default_level(model)
        )
        await session.commit()

    if refusal:
        generations.answer_with(refusal, recorder.record, place)
        return place.receipt

    if not hasattr(generations.tutor, "converse"):
        """A TUTOR THAT CANNOT USE TOOLS answers in words alone, from what
        was asked: where the person is goes with the tools that read it
        (`briefing.py`). Every tutor in `llm.py` can use them; a stand-in in
        a test may not."""
        generations.start(conversation, recorder.record, model, cast(Any, thinking_level), place)
        return place.receipt

    """ONE TUTOR (`briefing.py`): the same for every question, given the kits
    what is on screen calls for, and set up as the course and the activity say."""
    tutor_briefing = await briefing.brief_tutor(
        backend, conversation, query, user, workspace_id, settings, starter_metadata, prefilling
    )
    recorder.prefilled = tutor_briefing.prefilled
    place.sent = prefill.sent_reads(tutor_briefing.prefilled)
    generations.start_with_tools(
        tutor_briefing.conversation,
        recorder.record,
        model,
        cast(Any, thinking_level),
        tutor_briefing.tools,
        tutor_briefing.server,
        tutor_briefing.pictures,
        tutor_briefing.preparers,
        name_conversation(workspace_id, user),
        place,
        recorder.save,
    )
    return place.receipt


@router.post("/workspaces/{workspace_id}/chat/tools")
async def post_tool_answer(
    workspace_id: Annotated[UUID, APIPath()],
    token: str,
    call: str,
    answer: ToolAnswer,
    _: UUID = Depends(authorize_workspace_access),
    generations: Generations = Depends(generations_dependency),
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
        if not await save_choice(session, workspace_id, user, card_choice):
            raise HTTPException(404, "no such question")
    return Response(status_code=204)


@router.post("/workspaces/{workspace_id}/chat/{message_id}/stop", status_code=204)
async def stop(
    workspace_id: Annotated[UUID, APIPath()],
    message_id: Annotated[UUID, APIPath()],
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
    generations: Generations = Depends(generations_dependency),
) -> Response:
    """Stop the answer to a question: the tutor says no more, and nothing more
    is asked of its provider.

    What it had said is kept, with what it had cost, as any answer is
    (`ChatAnswer.cut_short`), and everybody listening hears it end. An answer
    that had already ended stays as it was, and stopping it is answered the
    same way: what was wanted is so.

    ONLY THE ASKER'S, as the conversation is."""
    answer = generations.answer_to(message_id, workspace_id, user)
    if answer is not None:
        answer.stop()
        return Response(status_code=204)
    async with backend.database.session() as session:
        try:
            is_asked = await has_question(session, workspace_id, user, message_id)
        except NotTheirs:
            is_asked = False
    if not is_asked:
        raise HTTPException(404, "no such question")
    return Response(status_code=204)


def _heard(event: dict[str, Any]) -> dict[str, Any]:
    """A tool event as a listener is told it: without what is only for keeping."""
    return {key: value for key, value in event.items() if key not in ("asked", "round")}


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
    generations: Generations = Depends(generations_dependency),
) -> StreamingResponse:
    """The answer, as it is written.

    The token names a generation running in this process rather than a
    durable fact, so it is not spent by being read: a page that reloaded
    mid-answer picks the same one up again. What retires it is the answer
    being old, not somebody having heard it.

    A TUTOR WITH NOTHING TO SAY IS STILL THERE: thinking, or waiting for a
    tool. A comment every few seconds says so (`HEARTBEAT_SECONDS`), and a
    page that hears nothing at all knows the connection is gone.
    """
    generation = generations.claim(token)
    if generation is None:
        raise HTTPException(404, "nothing is being answered under that token")

    # A comment follows whatever is said, too (`RELEASE_SECONDS`). Said here
    # rather than above, which the generated client carries.
    async def stream_events() -> AsyncIterator[str]:
        async for delta in generation.follow_with_pauses(RELEASE_SECONDS, HEARTBEAT_SECONDS):
            if delta is None:
                yield HEARTBEAT
                continue
            if isinstance(delta, dict):
                yield format_event(AnswerEvent(type=delta["type"], tool=_heard(delta)).model_dump(mode="json"))
                continue
            yield format_event(AnswerEvent(type="delta", delta=delta).model_dump(mode="json"))
        yield format_event(
            AnswerEvent(
                type="end",
                text=generation.text,
                failure=describe_failure(generation.failure),
                cut_short=generation.cut_short,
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
    generations: Generations = Depends(generations_dependency),
) -> Transcript:
    """This person's conversation here, newest first.

    Scoped to the caller as well as the workspace: a workspace can have
    more than one person in it, and what somebody asked a tutor is theirs.

    An answer still being given says where to hear it (`Turn.token`).
    """
    async with backend.database.session() as session:
        transcript = await read_transcript(
            session,
            workspace_id,
            user,
            before,
            max(1, min(limit, 100)),
        )
    for turn in transcript.turns:
        if turn.answer is None and (answer := generations.answer_to(turn.message_id, workspace_id, user)):
            turn.token = answer.token
    return transcript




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
