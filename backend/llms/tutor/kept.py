"""What of an answer's parts is kept (`ChatAnswer.parts`), and how the rest
is had again.

NOTHING IS KEPT TWICE. An answer that used tools is kept as its words
(`ChatAnswer.text`) and its parts in order -- each stretch of words, each tool
call with its result. Two things in those parts are already kept elsewhere,
and are kept here only as a way back to them:

  - a stretch of words is the next `length` characters of `ChatAnswer.text`:
    the words between the calls, in order, ARE the answer's text;
  - what a read gave the tutor (`BY_REFERENCE`) is a file at the question's
    snapshot, or one of the tutor's own files at the version it read, or the
    runs it read -- each kept by the workspace. The part keeps the call, the
    first line of what it said (`head`), and what it read by id (`data`), and
    `remake` makes it again, as the tool made it, for the person who asked.

Every other result is kept as it was: short (an edit's outcome, a refusal),
or not kept anywhere else (what a board held as its editor showed it).

`keep` is what is written; `unkeep` is what the transcript and the model's
replay of earlier answers are given back.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any
from uuid import UUID

BY_REFERENCE = frozenset({"read_file", "read_run_output"})
"""The reads whose results are had again from the workspace rather than kept."""

KEPT_WHOLE = 400
"""A result this short is kept as it is: a reference would save nothing."""


def _head(name: str, text: str) -> str:
    """What a read said it was of, and as of when: its first line, or for the
    runs it read, the line that names each."""
    lines = text.split("\n")
    if name == "read_run_output":
        named = [line for line in lines if line.startswith("Run ")]
        if named:
            return "; ".join(named)[:KEPT_WHOLE]
    return lines[0][:KEPT_WHOLE]


def keep(parts: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """`parts` as they are written: words by length, reads by reference."""
    kept: list[dict[str, Any]] = []
    for part in parts:
        if part.get("type") == "text":
            kept.append({"type": "text", "length": len(str(part.get("text") or ""))})
            continue
        result = dict(part.get("result") or {})
        text = str(result.get("text") or "")
        if part.get("name") in BY_REFERENCE and result.get("ok", True) and len(text) > KEPT_WHOLE:
            result = {
                "ok": True,
                "head": _head(str(part.get("name")), text),
                "images": list(result.get("images") or []),
                "data": result.get("data"),
                "by_reference": True,
            }
        kept.append({**part, "result": result})
    return kept


def unkeep(parts: Sequence[Mapping[str, Any]] | None, text: str) -> list[dict[str, Any]] | None:
    """`parts` as they are read back: each stretch of words cut from `text`
    again, and each read kept by reference saying its first line, marked so
    the panel can ask for the rest (`remake`)."""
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
        given.append({**part, "result": result})
    return given


def pins_of(part: Mapping[str, Any]) -> tuple[dict[UUID, UUID], list[UUID] | None]:
    """What a read kept by reference read, by id: each file's content version
    by its entry, and the runs it read (None when it read none)."""
    data = (part.get("result") or {}).get("data") or {}
    versions: dict[UUID, UUID] = {}
    if data.get("entry") and data.get("version"):
        versions[UUID(str(data["entry"]))] = UUID(str(data["version"]))
    runs = [UUID(str(one)) for one in data.get("execution_ids") or []] if "execution_ids" in data else None
    return versions, runs
