"""What of an answer's parts is kept (`ChatAnswer.parts`), and how the rest
is had again.

NOTHING IS KEPT TWICE. An answer that used tools is kept as its words
(`ChatAnswer.text`) and its parts in order -- each stretch of words, each tool
call with its result. Two things in those parts are already kept elsewhere,
and are kept here only as a way back to them:

  - a stretch of words is the next `length` characters of `ChatAnswer.text`:
    the words between the calls, in order, ARE the answer's text;
  - what a read gave the tutor (`_is_by_reference`) is a file at the question's
    snapshot, or one of the tutor's own files at the version it read, or the
    runs it read -- each kept by the workspace. The part keeps the call, the
    first line of what it said (`head`), and what it read by id (`data`),
    and `routes.read_tool_again` makes it again for the person who asked.

  - the text of a file inside what a tool showed or was given: a document's
    JSON, a file the tutor wrote. The result names the file (`data.entry`),
    and the part keeps the version
    of the file that has that text, and what was said around it. Which
    version is found by comparing, character by character (`find_text`), so
    what is put back is always exactly what was taken out, and a text no
    version has is kept as it is.

Every other result is kept as it was: short (an edit's outcome, a refusal),
or not kept anywhere else. That is what the tutor's own Python printed, what
a whiteboard held as its editor listed it, and a document as its editor put it in
words: those come from the editor's code, which may put them another way by
the time somebody reads this.

`keep` is what is written; `unkeep` is what the transcript and the model's
replay of earlier answers are given back.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID

READS = frozenset({"read_file", "read_run_output"})
"""The tools whose whole result can be had again, when it names what it read."""

KEPT_WHOLE = 400
"""A result this short is kept as it is: a reference would save nothing."""


@dataclass(frozen=True)
class SavedText:
    """The part of a text that is a version of a file, from its beginning."""

    version: UUID
    at: int
    length: int


FindSaved = Callable[[UUID, str], Awaitable[SavedText | None]]
"""Which version of a file, by its entry, a text has in it
(`workspace.TutorView.find_saved_text`)."""


def find_text(version: UUID, body: str, text: str) -> SavedText | None:
    """Where `text` has the text of a version in it, as far as the two agree:
    a tool cuts a long file short. None when that is too little to matter."""
    if len(body) <= KEPT_WHOLE:
        return None
    at = text.find(body[: KEPT_WHOLE + 1])
    if at < 0:
        return None
    return SavedText(version, at, len(os.path.commonprefix([text[at:], body])))


def _is_by_reference(result: Mapping[str, Any]) -> bool:
    """Whether a result is a read that can be made again from what it names:
    one version of a file, or runs."""
    data = result.get("data") or {}
    return bool(data.get("version") or data.get("execution_ids"))


def _head(name: str, text: str) -> str:
    """What a read said it was of, and as of when: its first line, or for the
    runs it read, the line that names each."""
    lines = text.split("\n")
    if name == "read_run_output":
        named = [line for line in lines if line.startswith("Run ")]
        if named:
            return "; ".join(named)[:KEPT_WHOLE]
    return lines[0][:KEPT_WHOLE]


async def keep(parts: Sequence[Mapping[str, Any]], find_saved: FindSaved) -> list[dict[str, Any]]:
    """`parts` as they are written: words by length, reads and the text of
    files by reference."""
    kept: list[dict[str, Any]] = []
    for part in parts:
        if part.get("type") == "text":
            kept.append({"type": "text", "length": len(str(part.get("text") or ""))})
            continue
        result = dict(part.get("result") or {})
        text = str(result.get("text") or "")
        if part.get("name") in READS and _is_by_reference(result) and result.get("ok", True) and len(text) > KEPT_WHOLE:
            result = {
                "ok": True,
                "head": _head(str(part.get("name")), text),
                "images": list(result.get("images") or []),
                "data": result.get("data"),
                "by_reference": True,
            }
        elif part.get("name") != "write_file" and (saved := await _find(find_saved, result, text)):
            result = {
                "ok": result.get("ok", True),
                "head": text[: saved.at],
                "tail": text[saved.at + saved.length :],
                "images": list(result.get("images") or []),
                "data": {**result["data"], "version": str(saved.version), "length": saved.length},
                "by_reference": True,
            }
        elif part.get("name") == "write_file":
            content = str((part.get("input") or {}).get("content") or "")
            saved = await _find(find_saved, result, content)
            if saved is not None and saved.length == len(content):
                part = {**part, "input": {key: value for key, value in part["input"].items() if key != "content"}}
                result["data"] = {**result["data"], "version": str(saved.version), "length": saved.length}
        kept.append({**part, "result": result})
    return kept


async def _find(find_saved: FindSaved, result: Mapping[str, Any], text: str) -> SavedText | None:
    """`find_saved`, for the file a result names. An answer is never lost for
    want of this: whatever goes wrong, the text is kept as it is."""
    entry = (result.get("data") or {}).get("entry")
    if entry is None or len(text) <= KEPT_WHOLE:
        return None
    try:
        return await find_saved(UUID(str(entry)), text)
    except Exception:  # noqa: BLE001 -- reported, and the text kept
        logging.getLogger(__name__).exception("a tool's result is kept whole")
        return None


def unkeep(parts: Sequence[Mapping[str, Any]] | None, text: str) -> list[dict[str, Any]] | None:
    """`parts` as they are read back: each stretch of words cut from `text`
    again, and each read kept by reference saying its first line, marked so
    the panel can ask for the rest (`routes.read_tool_again`).

    Words after the last part are from an answer cut off while it was
    writing. The student saw them, so they are given as a part of their own."""
    if parts is None:
        return None
    given: list[dict[str, Any]] = []
    at = 0
    for part in parts:
        if part.get("type") == "text":
            length = int(part.get("length") or 0)
            given.append({"type": "text", "text": text[at : at + length]})
            at += length
            continue
        result = dict(part.get("result") or {})
        if result.get("by_reference"):
            result = {**result, "text": result.pop("head", "")}
            result.pop("tail", None)
        given.append({**part, "result": result})
    if text[at:]:
        given.append({"type": "text", "text": text[at:]})
    return given
