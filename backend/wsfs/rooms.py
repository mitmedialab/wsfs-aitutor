"""What a shared room owes the file underneath it, and the updates that settle it.

The room is a Yjs document in the collaboration service; the file is wsfs.
This decides which of the two is behind (`plan`) and builds the Yjs update
that takes a room to what the file says (`build_carry_update`). What fills an
empty one is `room_loss.build_first_update`. Pure: nothing here reaches a
service or the database. `keeper.py` does that.

The text lives in the document's `Text` named `CONTENT`, which is what the
browser's editor binds to.
"""

from __future__ import annotations

import os.path
import re
import time
from bisect import bisect_left, bisect_right
from collections import deque
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from itertools import accumulate, chain
from typing import Any, Union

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

    What was written may be in the room's text, which travels by the service,
    before the room's row says so: nothing orders the two.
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
    """A whole new document saying `text`, as an update, in characters that are
    new each time. What the tests make a room's document with.

    NOT WHAT FILLS A ROOM: the keeper sends `room_loss.build_first_update`,
    which is the same bytes each time. This one, sent to a room that already
    says `text`, would say it twice."""
    doc = _open_doc(b"")
    doc[CONTENT] += text
    return doc.get_update()


def build_carry_update(live: bytes, change: Change) -> bytes:
    """An update taking the room from what it holds to what the file now says.

    Built on the room's LIVE state, because a Yjs update computed against a
    stale one is dropped without a word.

    TAKES UP TO `MERGE_SECONDS`, so call it off the event loop: the
    comparisons let other threads run, and the document made here is this
    call's own.
    """
    doc = _open_doc(live)
    was = doc.get_state()
    text = doc[CONTENT]
    with doc.transaction():
        for edit in _in_bytes(str(text), merge(str(text), change)):
            if edit.remove:
                del text[edit.at : edit.at + edit.remove]
            if edit.insert:
                text.insert(edit.at, edit.insert)
    return doc.get_update(was)


# -- carrying one writer's change into a room that has moved on ------------------------
#
# Three texts: `before`, where the writer started; `after`, what they stored;
# and the room, which began at `before` too and has been typed in since. It is
# done a PASSAGE at a time: a stretch of lines the writer changed, with those
# of the room's own changes that touch it. Where only the writer changed
# anything the room simply gets it. Where both did:
#
# NOTHING TYPED IS EVER REMOVED, AND NO LINE IS MADE OF TWO PEOPLE'S. A line
# the writer took out goes if the room still has it as it was. One that was
# typed in stays, whole, and so does every line the writer put there. Inside a
# line both changes are made only where they touch different words of it
# (`_merge_line`); otherwise both people's lines are there. By letters alone,
# `assert` typed over `pass` was found to hold the old word's `ass`, which went
# when a program replaced the line, and the two lines were run into one.
#
# That holds however bad the comparisons are, which is what lets them stop
# at `MERGE_SECONDS`. One that ran out of time calls more of the text removed
# and typed again than really was; so more is kept, some of it out of place.
#
# THE SAME TYPING IS SAID ONCE. The room often holds the writer's change
# already, or half of it: a page saved as it closed, a store that raced its
# own note. See `_is_typed_further`.
#
# `__tests__/rooms.py` checks all of it, over thousands of made-up edits.

MERGE_SECONDS = 2.0
"""The longest one change is compared for. An edit takes milliseconds; two
texts of 40,000 characters with nothing in common would take five seconds,
and ten times the text a hundred times that."""

SMALLEST_PIECE = 8
"""How many characters of somebody's typing there have to be to each place
where the other text has more inside it, to be called the same typing
(`_is_typed_further`). With fewer, short words found in pieces of somebody
else's paragraph are taken for held already, and lost. With more, one person's
quick changes here and there are taken for two people's, and said twice."""


@dataclass(frozen=True)
class Edit:
    """At `at` in the room, `remove` characters go and then `insert` comes."""

    at: int
    remove: int = 0
    insert: str = ""


@dataclass(frozen=True)
class _Passage:
    """The same stretch of lines in the three texts, and where it is in the room."""

    before: str
    after: str
    room: str
    at: int


@dataclass(frozen=True)
class _Step:
    """One step from a text `x` to a text `y`: a run of characters both have
    (`=`), only `x` has (`-`) or only `y` has (`+`), and where it is in each."""

    op: str
    x: int
    y: int
    length: int


def merge(live: str, change: Change) -> list[Edit]:
    """The edits that take the room from `live` to what `change` makes of it,
    in order, each placed in `live` as it is now: apply them latest first."""
    ends_at = time.monotonic() + MERGE_SECONDS
    # Asked of the whole text too: a blank line typed among blank lines can
    # have its beginning and its end taken for different passages.
    if _is_one_place_typed_further(change.before, change.after, live):
        return []
    if _is_one_place_typed_further(change.before, live, change.after):
        return _to_edits(_compare(live, change.after, ends_at), change.after)
    return [
        replace(edit, at=passage.at + edit.at)
        for passage in _find_passages(change, live, ends_at)
        for edit in _merge_passage(passage, ends_at)
    ]


def _merge_passage(passage: _Passage, ends_at: float) -> list[Edit]:
    before, after, room = passage.before, passage.after, passage.room
    if after in (before, room):
        return []
    if room == before:
        # Tidied, so that a line typed anew is replaced in one piece.
        return _to_edits(_compare(room, after, ends_at, tidied=True), after)

    written = _compare(before, after, ends_at)
    drift = _compare(before, room, ends_at)
    if _is_typed_further((before, after, room), written, drift, _compare(after, room, ends_at), ends_at):
        return []
    rest = _compare(room, after, ends_at)
    if _is_typed_further((before, room, after), drift, written, rest, ends_at):
        return _to_edits(rest, after)

    return _merge_lines(before, after, room, ends_at)


@dataclass(frozen=True)
class _Run:
    """Units `start` to `end` of `before`, and what one person has in their
    place, which begins at unit `at` of theirs."""

    start: int
    end: int
    now: Sequence[str]
    at: int


def _find_runs(before: Sequence[str], text: Sequence[str], ends_at: float) -> list[_Run]:
    """What takes `before` to `text`, in whole units (lines, or words), in
    order. As many units as were replaced are taken for each one made another."""
    different = dict.fromkeys(chain(before, text))
    if len(different) > _LETTERS:
        return [_Run(0, len(before), text, at=0)]
    letters = {unit: chr(_FIRST_LETTER + number) for number, unit in enumerate(different)}
    steps = _compare("".join(map(letters.__getitem__, before)), "".join(map(letters.__getitem__, text)), ends_at)
    runs: list[_Run] = []
    start = end = at = 0
    for step in [*steps, _Step("=", len(before), len(text), 0)]:
        if step.op == "-":
            end = step.x + step.length
        elif step.op == "=":
            now = text[at : step.y]
            if len(now) == end - start:
                runs += [_Run(start + n, start + n + 1, [unit], at + n) for n, unit in enumerate(now)]
            elif now or end > start:
                runs.append(_Run(start, end, now, at))
            start = end = step.x + step.length
            at = step.y + step.length
    return runs


class _Drift:
    """What became of the units of `before` in the room."""

    def __init__(self, before: Sequence[str], room: Sequence[str], ends_at: float) -> None:
        self.runs = _find_runs(before, room, ends_at)
        self.starts = list(accumulate(map(len, room), initial=0))
        """Where in the room each of its units starts, and the last ends."""
        self.kept: list[int | None] = []
        """Which unit of the room each unit of `before` is; None if it is gone."""
        self.gaps: list[int] = []
        """Which unit of the room what is put before each unit of `before` goes
        before: ahead of what was typed at that very place, and after what was
        typed over the units above it."""
        ahead = 0
        for run in [*self.runs, _Run(len(before), len(before), (), len(room))]:
            self.kept += range(len(self.kept) + ahead, run.start + ahead)
            self.gaps += range(len(self.gaps) + ahead, run.start + 1 + ahead)
            after = run.at + len(run.now)
            self.kept += [None] * (run.end - run.start)
            self.gaps += [after] * (run.end - run.start)
            ahead = after - run.end

    def find_touching(self, run: _Run) -> Sequence[_Run]:
        first = bisect_left(self.runs, run.start, key=lambda one: one.end)
        return self.runs[first : bisect_right(self.runs, run.end, key=lambda one: one.start)]

    def put(self, run: _Run) -> Iterator[Edit]:
        """The writer's `run` as edits of the room: what they put there, in one
        piece, and what they took out that the room still has.

        Unless the room has it, typed at the same place: the typing of one
        person, who also saved it. A few letters may be two people's."""
        typed = "".join(run.now)
        held = "\n" + "".join(chain.from_iterable(one.now for one in self.find_touching(run)))
        is_held = len(typed.strip()) >= SMALLEST_PIECE and "\n" + typed.strip("\r\n") in held
        if typed and not is_held:
            yield Edit(at=self.starts[self.gaps[run.start]], insert=typed)
        for unit in self.kept[run.start : run.end]:
            if unit is not None:
                yield Edit(at=self.starts[unit], remove=self.starts[unit + 1] - self.starts[unit])


def _merge_lines(before: str, after: str, room: str, ends_at: float) -> list[Edit]:
    """A passage both changed, by whole lines."""
    # The last line of a file may have no break. Each text is given one more
    # meanwhile, so that every line has its own.
    is_at_end = any(text and not text.endswith("\n") for text in (before, after, room))
    if is_at_end:
        before, after, room = before + "\n", after + "\n", room + "\n"
    lines, now = before.splitlines(keepends=True), room.splitlines(keepends=True)
    drift = _Drift(lines, now, ends_at)
    remade = {run.start: run for run in drift.runs if run.end - run.start == len(run.now) == 1}
    edits: list[Edit] = []
    for run in _find_runs(lines, after.splitlines(keepends=True), ends_at):
        within = None
        if run.end - run.start == len(run.now) == 1:
            old, new = lines[run.start], run.now[0]
            unit = drift.kept[run.start]
            if unit is not None:
                within = _to_edits(_compare(old, new, ends_at, tidied=True), new)
            elif run.start in remade:
                unit = remade[run.start].at
                within = _merge_line(old, new, now[unit], ends_at)
            if within is not None and unit is not None:
                edits += [replace(edit, at=drift.starts[unit] + edit.at) for edit in within]
                continue
        edits += drift.put(run)
    edits.sort(key=lambda edit: edit.at)
    return _drop_last_break(edits, room) if is_at_end else edits


_WORDS = re.compile(r"\w+|\s+|[^\w\s]")

LONG_LINE = 200
"""A line of more characters than this is a paragraph, or a whole file with no
line breaks. Two versions of it, one after the other, would be harder to put
right than both people's words side by side."""


def _merge_line(old: str, new: str, line: str, ends_at: float) -> list[Edit] | None:
    """The edits that make in `line`, which is the room's version of `old`, the
    change from `old` to `new`; None if both changed the same words of it."""
    words = _WORDS.findall(old)
    drift = _Drift(words, _WORDS.findall(line), ends_at)
    written = _find_runs(words, _WORDS.findall(new), ends_at)
    if len(old) <= LONG_LINE and any(map(drift.find_touching, written)):
        return None
    return list(chain.from_iterable(map(drift.put, written)))


def _drop_last_break(edits: Sequence[Edit], room: str) -> list[Edit]:
    """`edits` of `room`, whose last break was only lent to it, as edits of the
    text without it, that make what they made without its last break."""
    lent, kept = len(room) - 1, len(room)
    changed = list(edits)
    index = len(changed)
    while index and changed[index - 1].at + changed[index - 1].remove == kept:
        index -= 1
        last = changed[index]
        if last.insert:
            changed[index] = replace(last, insert=last.insert[:-1])
            break
        kept = last.at
    else:
        if kept:
            changed.insert(index, Edit(at=kept - 1, remove=1))
    return [
        Edit(at=lent, insert="\n" + edit.insert)
        if edit.at > lent
        else replace(edit, remove=min(edit.remove, lent - edit.at))
        for edit in changed
    ]


def _is_typed_further(
    texts: tuple[str, str, str],
    first: Sequence[_Step],
    both: Sequence[_Step],
    second: Sequence[_Step],
    ends_at: float,
) -> bool:
    """Whether `texts` are one text being typed: `late` is `early` with more
    done to it, not something else done to `before`.

    `first` goes from `before` to `early`, `second` from there to `late`, and
    `both` from `before` to `late`. If `early` lies on the way, what the two
    halves change adds up to what the whole does. Changes in different places
    never do. Nor may what was typed first be gone, or be found only in bits,
    or across two lines (`_is_line_taken_apart`).
    """
    if _is_one_place_typed_further(*texts):
        return True
    if time.monotonic() >= ends_at or _measure(both) != _measure(first) + _measure(second):
        return False
    for typed in first:
        if typed.op != "+":
            continue
        start, end = typed.y, typed.y + typed.length
        if any(step.op == "-" and step.x < end and start < step.x + step.length for step in second):
            return False
        within = [step for step in second if step.op == "+" and start <= step.x < end]
        if typed.length < len(within) * SMALLEST_PIECE:
            return False
        if any(_is_line_taken_apart(texts[1], step.x, texts[2][step.y : step.y + step.length]) for step in within):
            return False
    return True


def _is_line_taken_apart(early: str, at: int, more: str) -> bool:
    """Whether `more`, in the middle of a line of `early`, holds the end of
    one line and the beginning of another. That line is then in neither:
    `add row 113` is spelled across `add row 140` and `add row 213`, and was
    lost as held already. Somebody who only pressed Enter there split their
    own line, which is still what they typed."""
    is_mid_line = 0 < at < len(early) and early[at - 1] != "\n" and early[at] != "\n"
    return is_mid_line and "\n" in more and not more.isspace()


def _is_one_place_typed_further(before: str, early: str, late: str) -> bool:
    """`_is_typed_further`, of typing in one place alone, where it is certain
    however short: `late` begins with all of `early` up to where the typing
    stops, and ends with all of `before` that follows it. A place may be
    several: an `x` typed between the two of `xx` could be any of three."""
    typed = len(early) - len(before)
    if typed <= 0:
        return False
    end, early_end, late_end = before[::-1], early[::-1], late[::-1]
    first = len(before) - min(_count_shared(end, early_end), _count_shared(end, late_end))
    last = min(_count_shared(before, early), _count_shared(early, late) - typed)
    return first <= last and len(late) >= len(early)


def _count_shared(a: str, b: str) -> int:
    """How many characters both begin with."""
    return len(os.path.commonprefix((a, b)))


def _measure(steps: Sequence[_Step]) -> int:
    return sum(step.length for step in steps if step.op != "=")


def _to_edits(steps: Sequence[_Step], y: str) -> list[Edit]:
    """`steps` from the room to `y`, as edits of the room."""
    return [
        Edit(at=step.x, remove=step.length)
        if step.op == "-"
        else Edit(at=step.x, insert=y[step.y : step.y + step.length])
        for step in steps
        if step.op != "="
    ]


def _compare(x: str, y: str, ends_at: float, *, tidied: bool = False) -> list[_Step]:
    """The steps from `x` to `y`, as few characters as there is time to find.

    `tidied`: a word both have, between two longer pieces they do not, is said
    as replaced with them, as a person would describe it."""
    steps: list[_Step] = []
    at_x = at_y = 0
    for op, length in diff(
        x,
        y,
        timelimit=max(ends_at - time.monotonic(), 1e-6),  # zero is no limit at all
        checklines=False,
        cleanup="Semantic" if tidied else "No",
    ):
        steps.append(_Step(op, at_x, at_y, length))
        at_x += 0 if op == "+" else length
        at_y += 0 if op == "-" else length
    return steps


# Lines are compared as text with one character for each different line. The
# first is past the surrogates, which no text may hold.
_FIRST_LETTER = 0xE000
_LETTERS = 0x110000 - _FIRST_LETTER


def _find_passages(change: Change, live: str, ends_at: float) -> Iterator[_Passage]:
    """Where the writer or the room changed whole lines, in order.

    BY WHOLE LINES, because two people's code has the same words in it.
    Character by character, a line is as well found in pieces of somebody
    else's, and deleting it took those pieces out of theirs."""
    lines_of = {text: text.splitlines(keepends=True) for text in (change.before, change.after, live)}
    letters: dict[str, str] = {}
    for line in chain(*lines_of.values()):
        if line in letters:
            continue
        if len(letters) == _LETTERS:
            yield _Passage(change.before, change.after, live, at=0)
            return
        letters[line] = chr(_FIRST_LETTER + len(letters))
    spelled = {text: "".join(map(letters.__getitem__, lines)) for text, lines in lines_of.items()}
    starts_of = {
        text: list(accumulate(map(len, lines), initial=0)) for text, lines in lines_of.items()
    }

    def find_changed(text: str, side: int) -> Iterator[tuple[int, int, int, int]]:
        """Each run of lines removed or added: where it starts and ends in
        `before`, how much longer that makes `text`, and `side`."""
        before_starts, starts = starts_of[change.before], starts_of[text]
        for step in _compare(spelled[change.before], spelled[text], ends_at):
            start = before_starts[step.x]
            if step.op == "-":
                end = before_starts[step.x + step.length]
                yield start, end, start - end, side
            elif step.op == "+":
                yield start, start, starts[step.y + step.length] - starts[step.y], side

    changed = deque(sorted([*find_changed(change.after, 0), *find_changed(live, 1)]))
    ahead = [0, 0]  # how much longer `after` and the room are than `before`, by now
    while changed:
        start, end, *_ = changed[0]
        after_start, room_start = start + ahead[0], start + ahead[1]
        while changed and changed[0][0] <= end:
            _, run_end, longer, side = changed.popleft()
            end = max(end, run_end)
            ahead[side] += longer
        yield _Passage(
            before=change.before[start:end],
            after=change.after[after_start : end + ahead[0]],
            room=live[room_start : end + ahead[1]],
            at=room_start,
        )


def _in_bytes(live: str, edits: Sequence[Edit]) -> list[Edit]:
    """`edits`, latest first, placed and measured as pycrdt (0.14) does: by
    UTF-8 byte. Latest first, so that each earlier place stays true."""
    placed: list[Edit] = []
    at_character = at_byte = 0
    for edit in edits:
        at_byte += len(live[at_character : edit.at].encode())
        at_character = edit.at
        removed = live[edit.at : edit.at + edit.remove]
        placed.append(Edit(at=at_byte, remove=len(removed.encode()), insert=edit.insert))
    return placed[::-1]
