"""The tutor's routes: asking, hearing, and the transcript.

Included beside the file system's router and at the same prefix, so every URL
is the one it was when these lived in `wsfs/main.py`. The file system is reached
only through `wsfs.backend.get_backend`: a question carries snapshots of the
workspace, and a board's picture is one of its blobs. Nothing in `wsfs` imports
from here.

The rows these routes write (`chat_*`) are this package's own, in `models.py`.
"""

from __future__ import annotations

from dataclasses import replace as dataclass_replace

import base64
import functools
from collections.abc import AsyncIterator, Sequence
from datetime import datetime
from typing import Annotated, Any, cast
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Response
from fastapi import Path as APIPath
from fastapi.responses import JSONResponse, StreamingResponse

from database.sqlmodel_utils.associations import now
from routes.dependencies import authorize_workspace_access
from routes.tutor_availability import unavailable_for
from wsfs.backend import Backend, backend_dependency
from wsfs.main import referenced_by, sent

from . import board_tutor, code_tutor, document_tutor, mounts
from . import tutor as tutoring
from .contract import (
    Answering,
    Asked,
    Asking,
    BoardShown,
    DocumentShown,
    ToolAnswer,
    Transcript,
)
from .models import ChatAnswered, ChatTiming, ChatUsage


NOT_CONFIGURED = (
    "The tutor isn't set up on this server yet: it needs an API key for one"
    " model provider (see `.env.example`)."
)
"""What a question gets when no provider has a key. The rest of the app works."""


@functools.cache
def get_answering() -> tutoring.Tutoring:
    """The tutor and the generations it has under way: one per process.

    BUILT ON FIRST USE, and imported there too. `llm` builds the provider
    clients, which want their keys, and nothing that only describes these
    routes (`generate.py`) or merely imports them should need any.
    """
    from .deployed import TUTOR

    return tutoring.Tutoring(TUTOR, now)


async def answering_dependency() -> tutoring.Tutoring:
    """`get_answering`, as the routes' dependency: a coroutine, so FastAPI
    calls it on the event loop rather than in a worker thread."""
    return get_answering()


router = APIRouter(prefix="/wsfs")


# -- the tutor ---------------------------------------------------------------------


@router.post("/workspaces/{workspace_id}/chat")
async def ask(
    workspace_id: Annotated[UUID, APIPath()],
    request: Asking,
    user: UUID = Depends(authorize_workspace_access),
    backend: Backend = Depends(backend_dependency),
    answering: tutoring.Tutoring = Depends(answering_dependency),
) -> Asked:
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
    is_configured = getattr(answering.tutor, "configured", True)
    if (
        is_configured
        and request.model is not None
        and request.model not in answering.offered
    ):
        raise HTTPException(
            422,
            f"no such model: {request.model}."
            f" Offered: {', '.join(answering.offered)}",
        )

    levels = answering.thinking(request.model)
    if is_configured and request.thinking is not None and request.thinking not in levels:
        raise HTTPException(
            422,
            f"no such thinking level for"
            f" {request.model or answering.model}:"
            f" {request.thinking}."
            + (
                f" Offered: {', '.join(levels)}"
                if levels
                else " It offers no choice of level."
            ),
        )

    async with backend.database.session() as session:
        conversation = await tutoring.prompt(
            session,
            backend.schema.text,
            backend.blobs,
            workspace_id,
            user,
            request,
            until=now(),
        )
        if not await tutoring.already_asked(session, request.message):
            for row in tutoring.rows_for(workspace_id, user, request):
                session.add(row)
            await session.commit()

    async def record(result: tutoring.Finished) -> None:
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
        async with backend.database.session() as writing:
            answer = ChatAnswered(
                message_id=request.message,
                workspace_id=workspace_id,
                user_id=user,
                text=result.text,
                model=result.model,
                thinking=result.thinking,
                failure=result.failure,
                parts=result.parts,
            )
            writing.add(answer)
            writing.add(
                ChatTiming(
                    answer_id=answer.id,
                    first_ms=result.first_ms,
                    total_ms=result.total_ms,
                )
            )
            if result.usage is not None:
                writing.add(
                    ChatUsage(
                        answer_id=answer.id,
                        input_tokens=result.usage.input_tokens,
                        output_tokens=result.usage.output_tokens,
                        cache_read_tokens=result.usage.cache_read_tokens,
                        cache_write_tokens=result.usage.cache_write_tokens,
                    )
                )
            await writing.commit()

    # Asked (user, workspace) before each question. A string is a refusal to
    # show the student instead of an answer; None lets the question through.
    # A server with no model provider's key refuses every question, saying so.
    refusal = (
        NOT_CONFIGURED
        if not is_configured
        else await unavailable_for(user, workspace_id)
    )
    if refusal:
        return Asked(
            message=request.message,
            token=answering.canned(refusal, record),
        )

    if not hasattr(answering.tutor, "converse"):
        """A TUTOR THAT CANNOT USE TOOLS answers in words alone, from what
        the question carried. Every tutor in `llm.py` can; a stand-in in a
        test may not."""
        return Asked(
            message=request.message,
            token=answering.start(
                conversation,
                record,
                request.model,
                cast(Any, request.thinking),
            ),
        )

    """EVERY QUESTION MAY LOOK AROUND THE WORKSPACE (`code_tutor.py`): read
    files, search them, read run output, point at lines, offer changes. Its
    reads are bound to this question -- its workspace, its snapshot, the
    person asking -- and check that person may still read it each time.
    ONE TOOL LIST PER KIND OF QUESTION, the same every time, so a provider
    can serve the prompt's start from its cache."""
    async with backend.database.session() as session:
        folders = await mounts.mounts_for(session, user, workspace_id)
    view = code_tutor.TutorView(
        backend=backend,
        workspace_id=workspace_id,
        user_id=user,
        snapshot=request.snapshot,
        authorize=authorize_workspace_access,
        asked_at=now(),
        folders=folders,
        author_label=mounts.author_label(backend.database.session, user, workspace_id, folders),
    )
    """AND ITS OTHER FOLDERS (`mounts.py`): the course's and the activity's
    own files, the tutor's own `/tutor` and `/memory` for the person asking,
    and the person's other activities, read with the same tools and written
    with `write_file` and `edit_file`. Listed after the question, so
    everything before it stays the same from one question to the next."""
    writer = mounts.FolderWriter(view=view, mounts=folders, asker=user)
    reads = {**code_tutor.server_tools(view), **mounts.server_tools(writer)}
    preparers = {"run_file": writer.prepare_run}
    if folders:
        conversation = await _with_folders(conversation, view, folders)

    async def pictures(digests: Sequence[str]) -> list[dict[str, Any]]:
        return await _pictures(backend, workspace_id, digests)

    tools: list[Any]
    server: dict[str, tutoring.ServerTool]
    if request.board is not None:
        """A BOARD IS OPEN: the tutor sees it, and has the board's tools
        too. See `board_tutor.py`. Everything above -- the question row, the
        prompt, the recording -- is the same as for any question."""
        conversation = _with_workspace(await _with_board(backend, conversation, request.board, workspace_id))
        tools = [*board_tutor.TOOLS, *code_tutor.TOOLS, *mounts.TOOLS]
        server = {"show_graph": board_tutor.shown_graph, **reads}
    elif request.document is not None:
        """A STRUCTURED DOCUMENT IS OPEN: the tutor sees its text, its
        description and a picture, and may edit it. See `document_tutor.py`.
        Its tools are carried out in the browser."""
        conversation = _with_workspace(await _with_document(backend, conversation, request.document, workspace_id))
        tools = [*document_tutor.TOOLS, *code_tutor.TOOLS, *mounts.TOOLS]
        server = dict(reads)
    else:
        conversation = _with_workspace(conversation)
        tools = [*code_tutor.TOOLS, *mounts.TOOLS]
        server = dict(reads)

    return Asked(
        message=request.message,
        token=answering.start_with_tools(
            conversation,
            record,
            request.model,
            cast(Any, request.thinking),
            tools,
            server,
            pictures,
            preparers,
        ),
    )


async def _with_folders(
    conversation: list[tutoring.Said], view: code_tutor.TutorView, folders: list[mounts.Mount]
) -> list[tutoring.Said]:
    """The prompt, with the tutor's other folders: what they are for
    (`mounts.FOLDERS_SYSTEM`) after the system prompts, and what is in them
    after the question.

    THE LISTING GOES WITH THE QUESTION, not among the system prompts, so
    everything before the question stays the same from one question to the
    next and a provider can serve it from its cache. It is not stored with
    the question: a later question carries its own, as it carries the files
    on screen."""
    systems = [one for one in conversation if one.role == "system"]
    rest = [one for one in conversation if one.role != "system"]
    question = rest[-1]
    folder_listing = await mounts.listing(view, folders)
    return [
        *systems,
        tutoring.Said(role="system", text=mounts.FOLDERS_SYSTEM),
        *rest[:-1],
        dataclass_replace(question, text=f"{question.text}\n\n{folder_listing}"),
    ]


def _with_workspace(conversation: list[tutoring.Said]) -> list[tutoring.Said]:
    """The prompt, with what the workspace tools are for and how to use them
    (`code_tutor.WORKSPACE_SYSTEM`), after every system prompt already there
    and before the conversation."""
    systems = [one for one in conversation if one.role == "system"]
    rest = [one for one in conversation if one.role != "system"]
    return [*systems, tutoring.Said(role="system", text=code_tutor.WORKSPACE_SYSTEM), *rest]


async def _owned_picture(
    backend: Backend, workspace_id: UUID, digest: str
) -> tutoring.Image | None:
    """A picture this workspace holds, fitted for a model -- or nothing."""
    async with backend.database.session() as session:
        if not await referenced_by(backend, session, workspace_id, digest):
            return None
    if not await backend.blobs.holds(digest):
        return None
    return tutoring.fitted(f"{digest[:12]}.png", "image/png", await backend.blobs.read(digest))


async def _pictures(
    backend: Backend, workspace_id: UUID, digests: Sequence[str]
) -> list[dict[str, Any]]:
    parts: list[dict[str, Any]] = []
    for digest in digests:
        image = await _owned_picture(backend, workspace_id, digest)
        if image is None:
            continue
        base64_text = base64.b64encode(image.data).decode()
        parts.append(
            {"type": "image_url", "image_url": {"url": f"data:{image.mime};base64,{base64_text}"}}
        )
    return parts


async def _with_board(
    backend: Backend, conversation: list[tutoring.Said], board: BoardShown, workspace_id: UUID
) -> list[tutoring.Said]:
    """The prompt, with the board: its instructions after the system
    prompts, and its description and picture with the question."""
    picture = (
        await _owned_picture(backend, workspace_id, board.picture)
        if board.picture
        else None
    )
    *before, asking = conversation
    systems = [one for one in before if one.role == "system"]
    turns = [one for one in before if one.role != "system"]
    board_description = board_tutor.describe_board(board.path, board.summary, picture is not None)
    return [
        *systems,
        tutoring.Said(role="system", text=board_tutor.BOARD_SYSTEM),
        *turns,
        tutoring.Said(
            role="user",
            text=f"{asking.text}\n\n{board_description}",
            images=(*asking.images, *([picture] if picture else [])),
        ),
    ]


async def _with_document(
    backend: Backend, conversation: list[tutoring.Said], document: DocumentShown, workspace_id: UUID
) -> list[tutoring.Said]:
    """The prompt, with the document: its instructions after the system
    prompts, and its text, description and picture with the question."""
    picture = (
        await _owned_picture(backend, workspace_id, document.picture)
        if document.picture
        else None
    )
    *before, asking = conversation
    systems = [one for one in before if one.role == "system"]
    turns = [one for one in before if one.role != "system"]
    document_description = document_tutor.describe_document(
        document.path, document.format, document.text, document.description, picture is not None
    )
    return [
        *systems,
        tutoring.Said(role="system", text=document_tutor.DOCUMENT_SYSTEM),
        *turns,
        tutoring.Said(
            role="user",
            text=f"{asking.text}\n\n{document_description}",
            images=(*asking.images, *([picture] if picture else [])),
        ),
    ]


@router.post("/workspaces/{workspace_id}/chat/tools")
async def tool_answered(
    workspace_id: Annotated[UUID, APIPath()],
    token: str,
    call: str,
    answer: ToolAnswer,
    _: UUID = Depends(authorize_workspace_access),
    answering: tutoring.Tutoring = Depends(answering_dependency),
) -> Response:
    """The browser, reporting on a tool the tutor asked it to use."""
    generation = answering.claim(token)
    if generation is None or not generation.answered(call, answer.model_dump()):
        raise HTTPException(404, "nothing is waiting for that")
    return JSONResponse({"ok": True})


@router.get(
    "/workspaces/{workspace_id}/chat/stream",
    response_class=StreamingResponse,
    responses={
        200: {
            "model": Answering,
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
    answering: tutoring.Tutoring = Depends(answering_dependency),
) -> StreamingResponse:
    """The answer, as it is written.

    The token names a generation running in this process rather than a
    durable fact, so it is not spent by being read: a page that reloaded
    mid-answer picks the same one up again. What retires it is the answer
    being old, not somebody having heard it.
    """
    generation = answering.claim(token)
    if generation is None:
        raise HTTPException(404, "nothing is being answered under that token")

    async def written() -> AsyncIterator[str]:
        async for delta in generation.follow():
            if isinstance(delta, dict):
                yield sent(
                    Answering(type=delta["type"], tool=delta).model_dump(mode="json")
                )
                continue
            yield sent(Answering(type="delta", delta=delta).model_dump(mode="json"))
        yield sent(
            Answering(
                type="ended",
                text=generation.text,
                failure=generation.failure,
            ).model_dump(mode="json")
        )

    return StreamingResponse(
        written(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/workspaces/{workspace_id}/chat")
async def conversation(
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


