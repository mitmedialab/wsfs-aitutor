"""What a room should hold once the service has lost something of it.

A service that was restarted may come back holding an older room, an empty
one, or none. The file and its history are what is durable, and this host keeps
a copy of each room besides (`Kept`). `put_back` returns what a room lacks from
that copy; `bring_forward` decides by the text where the copy is too old. Pure,
as `rooms.py` is: `keeper.py` reads the service and the database, and asks.
"""

from __future__ import annotations

from collections import Counter
from collections.abc import Container, Iterable, Sequence
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from itertools import pairwise
from typing import Any, Iterator, Literal
from uuid import UUID

from fast_diff_match_patch import diff
from pycrdt import Doc, Text

from .minted import minted_at
from .rooms import CONTENT, Change, StoredFile, build_carry_update


def _open(update: bytes) -> Doc[Any]:
    doc: Doc[Any] = Doc()
    doc[CONTENT] = Text()
    if update:
        doc.apply_update(update)
    return doc


def text_in(update: bytes) -> str:
    """The text the document in `update` says."""
    return str(_open(update)[CONTENT])


def build_first_update(text: str, *, entry: str, version: str) -> bytes:
    """A whole new document saying `text`, as an update: what fills a room.
    `text` is what the file `entry` says at `version`.

    THE SAME BYTES EVERY TIME, under a client id taken from the version. Sent
    twice, or sent again to a room the service lost, it says the text once,
    and a browser's own copy of the first merges with the second. It is still
    for a room nobody filled some other way: the characters of another seed
    are other characters."""
    doc = Doc(client_id=seeding_client(entry, version))
    doc[CONTENT] = Text()
    doc[CONTENT] += text
    return doc.get_update()


def seeding_client(entry: str, version: str) -> int:
    """The Yjs client id of the seed of `entry` at `version`: 32 bits, as a
    browser's own are."""
    return int.from_bytes(sha256(f"{entry}@{version}".encode()).digest()[:4])


def clients_of(update: bytes) -> set[int]:
    """Whose insertions the document in `update` holds, by Yjs client id.
    Empty for a document nobody ever put anything in, which is not the same as
    one whose text somebody deleted."""
    return set(_clocks(_open(update).get_state()))


def _clocks(state: bytes) -> dict[int, int]:
    """A Yjs state vector, read: how far each client's insertions go."""
    numbers: list[int] = []
    value = shift = 0
    for byte in state:
        value |= (byte & 0x7F) << shift
        shift += 7
        if not byte & 0x80:
            numbers.append(value)
            value = shift = 0
    return dict(zip(numbers[1::2], numbers[2::2]))


def holds_all_of(live: bytes, state: bytes) -> bool:
    """Whether every character that a document in `state` (a Yjs state vector)
    had was in the room at some time. One that the room doesn't say was then
    deleted, not lost: a deleted character leaves its number behind."""
    return bool(_clocks(state)) and covers(state_of(live), state)


def covers(state: bytes, other: bytes) -> bool:
    """Whether a document in `state` had every character that one in `other`
    did (both Yjs state vectors)."""
    held = _clocks(state)
    return all(held.get(client, 0) >= clock for client, clock in _clocks(other).items())


def state_of(update: bytes) -> bytes:
    """What the document in `update` holds, as a Yjs state vector."""
    return _open(update).get_state()


def state_of_both(one: bytes, other: bytes) -> bytes:
    """What a document holds that has all of two others, by their state
    vectors."""
    clocks = _clocks(one)
    for client, clock in _clocks(other).items():
        clocks[client] = max(clock, clocks.get(client, 0))
    numbers = [len(clocks), *(number for pair in clocks.items() for number in pair)]
    return b"".join(map(_as_varint, numbers))


def _as_varint(number: int) -> bytes:
    written = bytearray()
    while number > 0x7F:
        written.append(number & 0x7F | 0x80)
        number >>= 7
    return bytes([*written, number])


@dataclass(frozen=True)
class Kept:
    """This host's own copy of a room's document, and the stored version whose
    whole text it holds."""

    version: str
    document: bytes


def put_back(live: bytes, kept: bytes) -> tuple[bytes, bytes | None]:
    """The room with everything `kept` holds, and the update that takes it
    there: None when it lacks nothing.

    The characters are the ones the room had, so nothing is said twice, and a
    browser that still holds them adds nothing by bringing them back."""
    doc = _open(live)
    state, text = doc.get_state(), str(doc[CONTENT])
    doc.apply_update(kept)
    if _clocks(doc.get_state()) == _clocks(state) and str(doc[CONTENT]) == text:
        return live, None
    return doc.get_update(), doc.get_update(state)


@dataclass(frozen=True)
class SentCarry:
    """A write from outside a room, as it was last sent there, until the room's
    standing says that it has it."""

    since: str
    """Where the room stood."""
    version: str
    """The stored version that the update brings it to."""
    built_on: bytes
    """The room's document that the update was worked out on."""
    update: bytes


def become_of(sent: SentCarry, live: bytes) -> Literal["there", "send again", "lost"]:
    """What to do about `sent`, whose sending may have failed, now that the room
    reads as `live`. A service can take an update and answer with an error.

    - `there`: its characters are in the room, whatever was done to them since.
    - `send again`: the same bytes do no harm, however often the room has had
      them. They only delete, or the room says what it did, so that nobody has
      brought the same text by another way.
    - `lost`: the room has moved on without it, or lacks what it was worked out
      on. The change has to be worked out again."""
    held, built_on = _clocks(state_of(live)), _clocks(state_of(sent.built_on))
    after = _clocks(state_of(put_back(sent.built_on, sent.update)[0]))
    authors = after.keys() - built_on.keys()  # one that is new each time, or none if it only deletes
    if any(client in held or _in_32_bits(client) in held for client in authors):
        return "there"
    if any(held.get(client, 0) < clock for client, clock in built_on.items()):
        return "lost"
    return "send again" if not authors or text_in(live) == text_in(sent.built_on) else "lost"


def _in_32_bits(client: int) -> int:
    """The Yjs client id that Y-Sweet reads `client` as (0.9.1, measured): the
    bits past the first 32 or'ed over those. pycrdt makes ids of 53."""
    short = shift = 0
    while client:
        short |= (client & 0x7F) << (shift % 32) & 0xFFFFFFFF
        client, shift = client >> 7, shift + 7
    return short


def is_within(text: str, whole: str) -> bool:
    """All of `text` is in `whole`, in order, with anything in between."""
    if text in whole:
        return True
    rest = iter(whole)
    return all(character in rest for character in text)


def as_in_order(versions: Sequence[StoredFile], partial: Container[str] = frozenset()) -> list[str]:
    """What a file's `versions`, newest first, would have said had each been
    made from the one before it.

    A save can wait for minutes, with its author offline, and land over what
    others stored meanwhile. Its room lacks nothing, and it says without their
    lines: read as the next version, it deleted them. Such a save was minted
    before one that the file already had (`minted.py`), or is known to be
    `partial`: its author's browser had not been brought all that the file said,
    as when the service stops reaching it. What it did is taken
    from the version nearest to it, which its author most likely started from,
    and done to what the file said by then. So is what is made from it in turn,
    until a version is nearer to the whole again.
    """
    stored = versions[::-1]
    whole: list[str] = []
    newest: datetime | None = None
    for n, one in enumerate(stored):
        minted = _minted_at(one.version)
        if n and (one.version in partial or (minted and newest and minted < newest)):
            start = min(range(n), key=lambda at: _distance(stored[at].text, one.text))
            whole.append(_with_change(whole[-1], Change(before=stored[start].text, after=one.text)))
        elif (
            n
            and whole[-1] != (before := stored[n - 1].text)
            and _distance(before, one.text) <= _distance(whole[-1], one.text)
        ):
            whole.append(_with_change(whole[-1], Change(before=before, after=one.text)))
        else:
            whole.append(one.text)
        newest = max(filter(None, (minted, newest)), default=None)
    return whole[::-1]


def _minted_at(version: str) -> datetime | None:
    try:
        return minted_at(UUID(version))
    except ValueError:
        return None


def _with_change(text: str, change: Change) -> str:
    """`text` with what somebody else did to it, or to an earlier one."""
    doc = _open(b"")
    doc[CONTENT] += text
    live = doc.get_update()
    return text_in(put_back(live, build_carry_update(live, change))[0])


def bring_forward(said: str, now: str, older: Iterable[str]) -> str:
    """What a room saying `said` should say, whose file says `now` and said
    `older` before that, newest first (as `as_in_order` gives them).

    Only for a room no copy speaks for (`Kept`): its text is all there is to
    tell one that went back in time from one with work nobody stored.

    - Saying what the file said on its way from one version to the next, it
      went back: the file's text, and nothing else.
    - Nearest to the file as it is now, it is ahead: its own.
    - Otherwise both: the file's text, with what the room says that the
      version nearest to it did not. When in doubt that keeps too much, which
      somebody can delete, rather than losing the only copy of something.
    """
    versions = [now, *older]
    for newer, text in pairwise(versions):
        if _is_on_the_way(said, text, newer):
            return now
    nearest = min(versions, key=lambda text: _distance(text, said))
    if nearest == now:
        return said
    return _with_change(now, Change(before=nearest, after=_union(nearest, said)))


def _is_on_the_way(text: str, before: str, after: str) -> bool:
    """`text` holds every line that `before` and `after` share, and nothing
    neither has: what a document says between the two.

    The letters alone don't say so. Those of `print(1)` are all found in a
    function somebody else has just stored, and the one who typed it saw it
    taken off their screen. So a line that is in neither has to be one half
    typed, or half deleted."""
    shared = _shared_lines(before, after)
    either = _union(before, after, twice=True)
    if not len(shared) <= len(text) <= len(either):
        return False
    return is_within(shared, text) and is_within(text, either) and _are_half_done(text, before, after)


_A_FEW = 40
"""Characters. A change no longer than this hardly spells out what somebody else
typed, and may have been typed at several places of one line."""


def _are_half_done(text: str, before: str, after: str) -> bool:
    """Whether each line of `text` that neither version has begins as a line
    that changed does, and ends as some line does: the one it is, or the next,
    which it runs into until its end is typed. One that begins as none does has
    to end as an old one, which can be deleted from the front. A new one is
    typed from there."""
    if sum(len(piece) for op, piece in _pieces(before, after) if op != "=") <= _A_FEW:
        return True
    old, new = Counter(before.splitlines(True)), Counter(after.splitlines(True))
    gone, come = list(old - new), list(new - old)
    for line in Counter(text.splitlines(True)) - (old | new):
        begins = max((_shared_length(line, one) for one in (*gone, *come)), default=0)
        ends_as = (*old, *come) if begins else gone
        ends = max((_shared_length(line[::-1], one[::-1]) for one in ends_as), default=0)
        if begins + ends < len(line):
            return False
    return True


def _shared_lines(before: str, after: str) -> str:
    """What the difference leaves alone, in whole lines. The letters that a line
    has in common with the one typed in its place are no text of either: a
    document between the two, with neither line, lacks them."""
    lines: list[str] = []
    pieces = list(_pieces(before, after))
    ends = {"-": "\n", "+": "\n"}
    """The last character so far of `before`, and of `after`."""
    for n, (op, piece) in enumerate(pieces):
        if op != "=":
            ends[op] = piece[-1:] or ends[op]
            continue
        start = 0 if set(ends.values()) == {"\n"} else piece.find("\n") + 1 or len(piece)
        end = len(piece) if n == len(pieces) - 1 else piece.rfind("\n") + 1
        lines.append(piece[start:end])
        ends = dict.fromkeys(ends, piece[-1:])
    return "".join(lines)


def _union(before: str, after: str, *, twice: bool = False) -> str:
    """Everything in either, each change's old text before its new.

    `twice` has the old text after the new as well: replaced from the front, a
    passage says the beginning of the new and the end of the old."""
    said: list[str] = []
    old = ""
    for op, piece in [*_pieces(before, after), ("=", "")]:
        if op == "=":
            said += [old, piece] if twice else [piece]
            old = ""
        else:
            said.append(piece)
            old += piece if op == "-" else ""
    return "".join(said)


def _distance(before: str, after: str) -> int:
    """About how many characters differ: what is on lines only one of the two
    has, or lies between the beginning and the end they share. Cheap, since a
    room is measured against every version of its file."""
    mine, theirs = Counter(before.splitlines(True)), Counter(after.splitlines(True))
    on_other_lines = sum(len(line) * n for line, n in ((mine - theirs) + (theirs - mine)).items())
    start = _shared_length(before, after)
    end = _shared_length(before[start:][::-1], after[start:][::-1])
    return min(on_other_lines, len(before) + len(after) - 2 * (start + end))


_PATIENCE = 0.05
"""Seconds spent looking for the smallest difference between two texts. Two with
little in common would take minutes; what is found by then is right all the
same, and says more changed than did."""


def _pieces(before: str, after: str) -> Iterator[tuple[str, str]]:
    """The difference as (`=`, `-` or `+`, the text it is about). Not always
    the smallest: see `_PATIENCE`."""
    at = after_at = 0
    for op, length in diff(before, after, timelimit=_PATIENCE, checklines=False):
        if op == "+":
            yield op, after[after_at : after_at + length]
        else:
            yield op, before[at : at + length]
            at += length
        if op != "-":
            after_at += length


def _shared_length(one: str, other: str) -> int:
    """How long a beginning the two share. By halves, comparing slices, which
    is many times faster than a character at a time."""
    low, high = 0, min(len(one), len(other))
    while low < high:
        middle = (low + high + 1) // 2
        if one[low:middle] == other[low:middle]:
            low = middle
        else:
            high = middle - 1
    return low
