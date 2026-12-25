"""What an answer's tool loop (`Generations._converse`) goes by: how many rounds
it has, what the model is told between them, and how a call is prepared,
carried out on the server and finished."""

from __future__ import annotations

import inspect
import re
from dataclasses import astuple
from typing import Any, Awaitable, Callable, cast

from .tutor import Usage


MOST_TOOL_ROUNDS = 12
"""How many times one answer may stop to use tools before it must finish in
words -- a bound on cost, and on a tutor stuck redrawing the same graph. How
much those rounds may read is bounded apart (`Limits.tokens_per_answer`).
See `test_the_last_round_is_told_to_end_in_words`.

TWELVE SINCE EVERY QUESTION CAN LOOK AROUND (`workspace.py`). Listing the
files, reading two of them, a search, a run's output, then pointing at lines
and offering a change is seven rounds before a word is said, and the six this
used to be cut a careful tutor off halfway through looking. Each round sends
the conversation again, so the bound is still worth having: twelve is
generous for looking and still stops a tutor reading the same file in a loop.
"""

FINISH_IN_WORDS = (
    "[This answer has no more tool calls. Answer now, in words, from what you have,"
    " and say so if there was something you did not get to look at.]"
)
"""What the model is told, after its last calls' results, when it must finish.
Sent to the model only: it is no part of the conversation that is kept."""

NOTE_TOOLS = frozenset({"write_file", "edit_file", "delete_file"})
"""The tools that only keep the tutor's notes (`mounts.kit`): what they
answer gives a model nothing more to tell the student."""

SHORTEST_REPLY = 120
"""How many characters said before keeping notes may be a reply. Fewer may be
only "Let me note where you are first.", with the reply still to come: a
model told to close after that sometimes did, and a reply said twice is
better than none."""

CLOSE_AFTER_NOTES = (
    "[Your notes are saved. If you replied to the student above, say only the word DONE;"
    " a hint or a question is a reply. If you have not replied yet, reply now.]"
)
"""What the model is told once it has replied and then kept notes. Sent to
the model only, as `FINISH_IN_WORDS` is, and the word is not passed on
(`Closing`).

A WORD TO SAY, because told to say nothing, some models write "(no reply
needed)" to the student. Claude Haiku 4.5 said its reply again after one in
eight such notes; with this, after none of 93 (Claude Sonnet 5, none of 64).
The same words at the end of the tool's result did not stop it."""


NOTHING_SAID_YET = (
    "[The student has not seen a word of a reply from you: anything you wrote before a tool call"
    " did not reach them. Write your whole reply to them now.]"
)
"""What the model is told when it has kept notes, or ended, and the student
has been shown no words at all. Sent to the model only.

THE MODEL MAY BELIEVE IT REPLIED. Claude Sonnet 5.6 and its like return what
they write before a tool call as hidden thinking, not as text. A model that
replied and then kept notes went on with a remark about an example nobody had
seen, or with nothing: 3 of 295 of Sonnet 5.6's answers were blank."""


class Closing:
    """What a model says after `CLOSE_AFTER_NOTES`, without the word it was
    asked for. It is held back only while it may still be that word alone, so
    anything else reaches the student as it is said."""

    _MAY_BE_DONE = re.compile(r"\W*(D(O(N(E\W*)?)?)?)?", re.IGNORECASE)

    def __init__(self) -> None:
        self._held: str | None = ""

    def pass_on(self, piece: str) -> str:
        """What of it to say now."""
        if self._held is None:
            return piece
        self._held += piece
        if self._MAY_BE_DONE.fullmatch(self._held):
            return ""
        said, self._held = self._held, None
        return said

    def finish(self) -> str:
        """What is left to say once it has ended: nothing, when it was the
        word."""
        held, self._held = self._held or "", None
        return "" if "done" in held.lower() or not held.strip() else held


ServerTool = Callable[[dict[str, Any]], "dict[str, Any] | Awaitable[dict[str, Any]]"]
"""A tool carried out on the server: given the call's input, its result
(`{ok, text, images, data}`), at once or awaited.

EITHER, so that `board.show_graph` -- which has nothing to wait for --
stays a plain function, and a tool that reads the workspace can be a
coroutine bound to its question (`workspace.TutorView`)."""

Preparer = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]
"""What the server adds to a browser tool's call before the browser gets it,
and to its result after.

Given the model's input, it answers `{"input": ...}`, what the browser is
sent instead -- the files a run needs, say, which the model never names and
the browser may not be able to read -- or `{"result": ...}`, the tool's
result without asking the browser at all (a run with nothing to run). Beside
`input` it may name a `finish`: given the browser's result, the result the
model is told (a run's writes kept on the server, say). The model's own input
is what is recorded either way: what is sent is the server's business, and
can be large."""

Finisher = Callable[[dict[str, Any]], Awaitable[dict[str, Any]]]


async def prepare_call(
    preparer: Preparer, tool_input: dict[str, Any]
) -> tuple[dict[str, Any], dict[str, Any] | None, Finisher | None]:
    """What to send the browser, the result if there is no need to, and what
    finishes the browser's result: a preparation that raises answers the
    call as failed, as a server tool's does."""
    try:
        preparation = await preparer(tool_input)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return tool_input, {
            "ok": False,
            "text": f"That tool failed: {reason or reason.__class__.__name__}. Carry on without it.",
        }, None
    if "result" in preparation:
        return tool_input, preparation["result"], None
    return preparation.get("input", tool_input), None, preparation.get("finish")


async def finish_result(finish: Finisher, result: dict[str, Any]) -> dict[str, Any]:
    """The browser's result as the model is told it; if finishing raises, the
    browser's own, said to have been only partly carried out."""
    try:
        return await finish(result)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return {
            **result,
            "text": f"{result.get('text', '')}\n(Its results could not all be kept: "
            f"{reason or reason.__class__.__name__}.)".strip(),
        }


async def run_server_tool(tool: ServerTool, tool_input: dict[str, Any]) -> dict[str, Any]:
    """A server tool's result -- awaited if it has to be, and a failure the
    model is told about rather than the end of the answer if it raises."""
    try:
        result = tool(tool_input)
        if inspect.isawaitable(result):
            result = await result
        return cast(dict[str, Any], result)
    except Exception as reason:  # noqa: BLE001 -- told to the model, which carries on
        return {
            "ok": False,
            "text": f"That tool failed: {reason or reason.__class__.__name__}. Carry on without it.",
        }


def total_tokens(usage: Usage) -> int:
    """Everything a request read and said, from its cache or not. A provider
    that counts nothing leaves an answer bounded by its rounds alone."""
    counts = (usage.input_tokens, usage.cache_read_tokens, usage.cache_write_tokens, usage.output_tokens)
    return sum(count or 0 for count in counts)


def add_usage(a: Usage, b: Usage) -> Usage:
    """Two rounds' usage as one answer's: every round is billed."""

    def add(x: int | None, y: int | None) -> int | None:
        return None if x is None and y is None else (x or 0) + (y or 0)

    return Usage(*(add(x, y) for x, y in zip(astuple(a), astuple(b))))
