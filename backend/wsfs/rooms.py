"""What a shared room owes the file underneath it, and the updates that settle it.

The room is a Yjs document in the collaboration service; the file is wsfs.
This decides which of the two is behind (`plan`) and builds the Yjs update
that closes the gap (`build_seed_update`, `build_carry_update`). Pure: nothing here reaches a
service or the database. `keeper.py` does that.

The text lives in the document's `Text` named `CONTENT`, which is what the
browser's editor binds to.
"""

from __future__ import annotations

import os.path
from dataclasses import dataclass
from difflib import SequenceMatcher
from typing import Any, Iterator, Union

from fast_diff_match_patch import diff

from pycrdt import Doc, Text

CONTENT = "content"
"""The name of the room document's shared `Text`."""


@dataclass(frozen=True)
class Standing:
    """A room: what its document holds, and what this host remembers of it.

    THE TEXT COMES FROM THE ROOM AND THE BASE DOES NOT. Keeping the base in
    the document would be honest and ruinous: advancing it is a write, so
    every store by anybody would cost a round trip to the collaboration
    server for every client that heard about it. It is bookkeeping, this host
    is the only thing that writes it, and this host has a much cheaper place
    to put it.
    """

    text: str
    base: str | None


@dataclass(frozen=True)
class StoredFile:
    """A file, as wsfs reports it: its text, and the stored version that says it."""

    text: str
    version: str


@dataclass(frozen=True)
class Change:
    """What one writer did, between two stored versions."""

    before: str
    after: str


@dataclass(frozen=True)
class NothingToDo:
    """The room stands where the file does: nothing to do."""


@dataclass(frozen=True)
class Seed:
    """Nobody ever filled the room: put the file's whole text in it."""

    text: str
    version: str


@dataclass(frozen=True)
class Rebase:
    """The room already says what the file says: only its base moves."""

    version: str


@dataclass(frozen=True)
class Carry:
    """The file moved on from the room's base: carry that change into the room."""

    since: str
    """The room's base, the stored version the change starts from."""
    version: str
    """Where the file stands now."""


@dataclass(frozen=True)
class Replacement:
    """A room this host never filled that holds text already: brought to the
    file's text by a diff, never seeded on top.

    Left by a service used before on this database (switched away from and
    back, after `generation.py` reset), or by a host that lost its table of
    rooms. Seeded, it would say both its own text and the file's.
    """

    text: str
    version: str


Plan = Union[NothingToDo, Seed, Rebase, Carry, Replacement]
"""What a room needs, as `plan` decides it."""


# -- what a room owes ------------------------------------------------------------------


def is_unseeded(room: Standing) -> bool:
    """Nobody has ever filled this room.

    Asked of the base and not of the text, because a file is allowed to be
    empty. See `test_the_room_of_an_empty_file_is_not_seeded_again`.
    """
    return room.base is None


def is_based_on_file(room: Standing, file: StoredFile) -> bool:
    """The room's base is the file's current version."""
    return room.base == file.version


def already_says_it(room: Standing, file: StoredFile) -> bool:
    """The same conclusion for a write whose bookkeeping has not arrived yet.

    The two travel by different routes -- the write through the server, the
    room's note of it through the document -- and nothing orders them.
    """
    return room.text == file.text


def plan(room: Standing, file: StoredFile) -> Plan:
    """What `room` needs to say what `file` says, asked in this order:
    `Seed` (or, for an unseeded room that holds text, `Rebase` or
    `Replacement`), `NothingToDo`, `Rebase`, else `Carry`."""
    if is_unseeded(room):
        if not room.text:
            return Seed(text=file.text, version=file.version)
        if already_says_it(room, file):
            return Rebase(version=file.version)
        return Replacement(text=file.text, version=file.version)
    if is_based_on_file(room, file):
        return NothingToDo()
    if already_says_it(room, file):
        return Rebase(version=file.version)
    assert room.base is not None
    return Carry(since=room.base, version=file.version)


# -- reading and writing a room --------------------------------------------------------


def _open_doc(update: bytes) -> Doc[Any]:
    doc = Doc()
    doc[CONTENT] = Text()
    if update:
        doc.apply_update(update)
    return doc


def standing_of(update: bytes, base: str | None) -> Standing:
    """What the room holds, put together with what this host remembers."""
    return Standing(text=str(_open_doc(update)[CONTENT]), base=base)


def build_seed_update(text: str) -> bytes:
    """A whole new document saying `text`, as an update: what fills a room.

    Send it only to a room nobody filled. Its characters are new ones, so in a
    room that already says `text` it would say it twice."""
    doc = _open_doc(b"")
    doc[CONTENT] += text
    return doc.get_update()


def build_carry_update(live: bytes, change: Change) -> bytes:
    """An update taking the room from what it holds to what the file now says.

    Built on the room's LIVE state, because a Yjs update computed against a
    stale one is dropped without a word.
    """
    doc = _open_doc(live)
    was = doc.get_state()
    _carry(doc[CONTENT], change)
    return doc.get_update(was)


# -- carrying one writer's change into a room that has moved on ------------------------


@dataclass(frozen=True)
class Edit:
    """One writer's change, at a position in the text they started from."""

    at: int
    remove: int
    insert: str


def _edits(change: Change) -> Iterator[Edit]:
    """`change` as edits positioned in `change.before`.

    Both sides are stored versions, so this describes only what that writer
    did. See `test_a_carried_change_keeps_another_member_s_unsaved_typing`.
    """
    at = 0
    after_at = 0
    for op, length in diff(change.before, change.after, timelimit=0, checklines=False):
        if op == "=":
            at += length
            after_at += length
        elif op == "-":
            yield Edit(at=at, remove=length, insert="")
            at += length
        else:
            yield Edit(at=at, remove=0, insert=change.after[after_at : after_at + length])
            after_at += length


def _elsewhere(before: str, live: str):
    """Where a position in `before` has ended up in `live`.

    The room has drifted from the version the change was written against, so
    the positions have to be found again rather than trusted.
    """
    blocks = SequenceMatcher(None, before, live, autojunk=False).get_matching_blocks()

    def map_position(at: int) -> int:
        for starts, lands, size in blocks:
            if at < starts:
                return lands
            if at < starts + size:
                return lands + (at - starts)
        return len(live)

    return map_position


def _upto(before: str, live: str):
    """Where a span ENDING at a position in `before` ends in `live`.

    Not where the position itself moved to: that moves forward past anything
    typed between two matched runs. This answers with the end of the run the
    span was in. See `test_a_deletion_spares_what_somebody_typed_just_after_it`.
    """
    blocks = SequenceMatcher(None, before, live, autojunk=False).get_matching_blocks()

    def ending(at: int) -> int:
        end = 0
        for starts, lands, size in blocks:
            if at <= starts:
                break
            if at <= starts + size:
                return lands + (at - starts)
            end = lands + size
        return end

    return ending


def _present(live: str, at: int, insert: str, after: str = "") -> int:
    """How much of `insert` the room already holds at `at`.

    The writer's text and the room's are usually the SAME typing, seen at two
    moments -- a page saved as it closed, a store that raced its own note --
    so what is missing is at most a tail. Inserting the whole thing again is
    how a line came to be said twice.

    A shared beginning is NOT enough, because text repeats itself: a JSON
    list's new item `{"id": "amp7og", ...}` put in front of `{"id":
    "a2gdfe", ...}` begins with the same fourteen characters as the item it
    is put in front of. Taken as held, those were skipped and the room was
    left with `{ 2gdfe"`. The room's copy of the typing is followed by what
    followed the insertion in the writer's text (`after`, from `before`), so
    the longest prefix that is ALSO followed by that is what is held; when
    none is (the room has moved on right there), the shared beginning is all
    there is to go on, as before.
    """
    longest = len(os.path.commonprefix([live[at : at + len(insert)], insert]))
    window = after[:_FOLLOWING_LENGTH]
    for have in range(longest, -1, -1):
        if live[at + have : at + have + len(window)] == window:
            return have
    return longest


# How much of what follows an insertion has to follow the room's copy of it too.
_FOLLOWING_LENGTH = 16


def _carry(text: Text, change: Change) -> None:
    """Apply `change` to `text` as edits, latest first.

    Latest first so that earlier positions stay valid as it goes, which is the
    whole of the bookkeeping this would otherwise need.
    """
    live = str(text)
    live_position = _elsewhere(change.before, live)
    ending = _upto(change.before, live)

    def byte(at: int) -> int:
        """pycrdt (0.14) indexes a Text by UTF-8 byte; positions here are
        characters. The text before `at` is untouched by the edits after
        it, which go first, so it is measured as the text stands now."""
        return len(str(text)[:at].encode("utf-8"))

    for edit in sorted(_edits(change), key=lambda edit: edit.at, reverse=True):
        if not edit.remove:
            # Anchored where the run before it ends, which is where the room's
            # own copy of this insertion starts if it has one.
            at = ending(edit.at)
            have = _present(str(text), at, edit.insert, change.before[edit.at :])
            if have < len(edit.insert):
                text.insert(byte(at + have), edit.insert[have:])
            continue
        at = live_position(edit.at)
        if edit.remove:
            # Both ends are placed in the room, not the start plus a length:
            # the span may be shorter here, and pycrdt panics rather than
            # raising when a deletion runs past the text. See
            # `test_a_deletion_never_reaches_past_a_room_that_has_shrunk`.
            end = ending(edit.at + edit.remove)
            if end > at:
                del text[byte(at) : byte(end)]
        if edit.insert:
            text.insert(byte(at), edit.insert)
