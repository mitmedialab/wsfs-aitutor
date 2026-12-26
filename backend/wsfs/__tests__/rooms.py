"""What a room owes its file (`plan`), and how a change is carried into a
room that has moved on since (`build_carry_update`).

Pure: the room is a pycrdt document built here, the file is two strings.
`keeper.py` checks the same rules through the keeper and each service.
"""

from __future__ import annotations

import random
import re
import time
from collections.abc import Callable, Sequence

import pytest
from pycrdt import Doc, Text

from wsfs import rooms
from wsfs.rooms import (
    CONTENT,
    Carry,
    Change,
    StoredFile,
    Rebase,
    Replacement,
    Seed,
    NothingToDo,
    Standing,
    build_carry_update,
    plan,
    build_seed_update,
    standing_of,
)


def _room(text: str) -> bytes:
    """A room saying `text`, as an update."""
    return build_seed_update(text)


def _after(live: bytes, change: Change) -> str:
    """What the room says once `build_carry_update` has been applied to it."""
    doc: Doc = Doc()
    doc[CONTENT] = Text()
    doc.apply_update(live)
    doc.apply_update(build_carry_update(live, change))
    return str(doc[CONTENT])


# -- plan ------------------------------------------------------------------------------


def test_a_room_with_no_base_is_seeded_and_one_with_a_base_never_is():
    file = StoredFile(text="print(1)\n", version="v2")
    assert plan(Standing(text="", base=None), file) == Seed(text="print(1)\n", version="v2")
    assert plan(Standing(text="print(1)\n", base="v2"), file) == NothingToDo()
    assert plan(Standing(text="print(1)\n", base="v1"), file) == Rebase(version="v2")
    assert plan(Standing(text="", base="v1"), file) == Carry(since="v1", version="v2")


def test_the_room_of_an_empty_file_is_not_seeded_again():
    """A file may be empty, so an empty room may be a filled one. Judged by
    its text, it would be seeded on every settle, its text put in again each
    time somebody typed into the file."""
    empty_room = Standing(text="", base="v1")
    assert plan(empty_room, StoredFile(text="", version="v1")) == NothingToDo()
    assert plan(empty_room, StoredFile(text="print(1)\n", version="v2")) == Carry(since="v1", version="v2")


def test_a_room_this_host_never_filled_but_that_holds_text_is_not_seeded_on_top():
    """A room the service kept from before (a switch away and back) is
    rebased when it already says the file, and replaced when it says
    anything else: seeding it would say both."""
    file = StoredFile(text="print(1)\n", version="v2")
    assert plan(Standing(text="print(1)\n", base=None), file) == Rebase(version="v2")
    assert plan(Standing(text="print(0)\n", base=None), file) == Replacement(text="print(1)\n", version="v2")


# -- carried ---------------------------------------------------------------------------


def test_a_carried_change_keeps_another_member_s_unsaved_typing():
    """Only the writer's change is carried, worked out between two stored
    versions. Worked out against the room instead, another member's typing
    that was never saved would read as text the writer deleted."""
    live = _room("a = 1\nb = 2\ntyped = 3\n")  # `typed` was never saved
    change = Change(before="a = 1\nb = 2\n", after="a = 1\nb = 20\n")
    assert _after(live, change) == "a = 1\nb = 20\ntyped = 3\n"


def test_a_deletion_spares_what_somebody_typed_just_after_it():
    """The end of a deleted span is placed by the run it was in. A position
    on the boundary between two runs moves forward past anything typed
    between them, and an end placed there deletes that typing too."""
    live = _room("one\ntwo\nnew\nthree\n")  # somebody typed `new` after `two`
    change = Change(before="one\ntwo\nthree\n", after="one\nthree\n")
    assert _after(live, change) == "one\nnew\nthree\n"


def test_a_deletion_never_reaches_past_a_room_that_has_shrunk():
    """Both ends of a deleted span are placed in the room. Its start plus its
    length in the writer's text can run past the end of a room that has lost
    text since, and pycrdt panics rather than raising when it does."""
    live = _room("abc")  # somebody deleted "defgh" and never saved
    change = Change(before="abcdefgh", after="a")
    assert _after(live, change) == "a"


def test_what_the_room_holds_is_read_with_the_base_the_host_remembers():
    room = standing_of(_room("print(1)\n"), "v1")
    assert room == Standing(text="print(1)\n", base="v1")
    assert standing_of(b"", None) == Standing(text="", base=None)


def test_a_change_after_a_non_ascii_character_is_carried_where_it_was_made() -> None:
    """pycrdt indexes a Text by UTF-8 byte. Positions found in the Python
    string were used as they were, so every carry after an `é` (or an emoji,
    or any accented name in a comment) landed early: `x = 1` -> `x =21`."""
    before = "# café\nx = 1\n"
    assert _after(_room(before), Change(before=before, after="# café\nx = 2\n")) == "# café\nx = 2\n"
    live = "# café 😀\nx = 1\ny = 0\n"  # the room moved on with a line the change never saw
    assert (
        _after(_room(live), Change(before="# café 😀\nx = 1\n", after="# café 😀\nx = 10\n"))
        == "# café 😀\nx = 10\ny = 0\n"
    )


def test_a_line_carried_into_a_large_file_takes_no_time() -> None:
    """Nothing else is answered while it is worked out. Compared character by
    character, this file took 23 seconds."""
    lines = [f"    value_{i} = compute(value_{i // 2}, {i * 7919 % 1000})\n" for i in range(800)]
    before = "".join(lines)
    typed = "".join([*lines[:100], "    # typed\n", *lines[100:]])
    after = "".join([*lines[:600], "    print(value_9)\n", *lines[600:]])

    started = time.perf_counter()
    carried = _after(_room(typed), Change(before=before, after=after))
    assert time.perf_counter() - started < 1
    assert carried == "".join([*lines[:100], "    # typed\n", *lines[100:600], "    print(value_9)\n", *lines[600:]])


def test_a_file_that_is_one_long_line_is_carried_by_its_characters() -> None:
    items = [f'{{"id": {i}, "x": {i * 31 % 97}}}' for i in range(2_000)]
    before, after = ", ".join(items), ", ".join([*items[:1_500], '{"id": -1}', *items[1_500:]])
    typed = ", ".join([*items[:10], '{"id": -2}', *items[10:]])
    assert _after(_room(typed), Change(before=before, after=after)) == ", ".join(
        [*items[:10], '{"id": -2}', *items[10:1_500], '{"id": -1}', *items[1_500:]]
    )


def test_a_line_added_among_others_like_it_is_carried() -> None:
    """Nobody was typing. The blank line the writer added was taken for one
    the room already had, because what follows it reads the same, and the
    room's next store took it out of the file again."""
    before, after = "\nx\n\n", "\n\nx\n    return a\n\n"
    assert _after(_room(before), Change(before=before, after=after)) == after


def test_a_line_spelled_across_two_of_the_room_s_is_still_carried() -> None:
    """The file is behind its room, which has two lines much like the one a
    program adds: `add row 113` can be read from the start of one and the end
    of the other, and is in neither."""
    theirs = "# add row 140 by hand\n# add row 213 by hand\n"
    for before, end in (("", ""), ("total = 0\n", "print(total)\n")):
        change = Change(before=before + end, after=f"{before}# add row 113 by hand\n{end}")
        said = _after(_room(before + theirs + end), change).splitlines()
        assert sorted(said) == sorted([*(before + theirs + end).splitlines(), "# add row 113 by hand"])


def test_a_line_typed_in_the_room_is_not_taken_apart_for_two_like_it() -> None:
    """The other way about: the room has the one, and the file comes with the two."""
    two = "# add row 140 by hand\n# add row 213 by hand\n"
    said = _after(_room("# add row 113 by hand\n"), Change(before="", after=two)).splitlines()
    assert sorted(said) == sorted([*two.splitlines(), "# add row 113 by hand"])


def test_two_people_s_lines_that_begin_alike_are_both_whole() -> None:
    """The `    x = ` they share was taken as typed once, and the room said
    `    x = 1` and then a line `2`."""
    before = "def f():\n"
    live = before + "    x = 2\n"  # typed, never saved
    assert (
        _after(_room(live), Change(before=before, after=before + "    x = 1\n"))
        == before + "    x = 1\n    x = 2\n"
    )


def test_a_paragraph_deleted_around_somebody_s_typing_leaves_the_line_they_typed_in() -> None:
    before = "keep\none\ntwo\nthree\nkeep\n"
    live = "keep\none\ntwo TYPED\nthree\nkeep\n"
    assert _after(_room(live), Change(before=before, after="keep\nkeep\n")) == "keep\ntwo TYPED\nkeep\n"


# -- over made-up edits ----------------------------------------------------------------
#
# A few hundred, the same every run. The text has emoji, blank lines and runs
# of the same line. Everything the writer adds is in Cyrillic and everything
# the member types is in Greek, so what became of each can be read off.

WRITER, MEMBER = "бгджзилптфцчшщ", "αβγδεζηθλμξπσφ"
WORDS = "def return value for item in if else print x y i 0 1 = ( ) : café 😀 👩‍👩‍👧".split()

with_and_without_time = pytest.mark.parametrize(
    "seconds", [rooms.MERGE_SECONDS, 1e-9], ids=["in time", "out of time"]
)
"""Out of time, each comparison answers with what it has at once. What a
timed-out one does to somebody's typing is the question."""


def _made_up_line(chance: random.Random, words: Sequence[str] = WORDS) -> str:
    return " " * chance.choice([0, 4, 4, 8]) + " ".join(chance.choices(words, k=chance.randrange(1, 8))) + "\n"


def _made_up_text(chance: random.Random, lines: int = 22) -> str:
    made: list[str] = []
    while len(made) < lines:
        line = _made_up_line(chance)
        made += [line] * chance.choice([1, 1, 1, chance.randrange(3, 9)]) if chance.random() < 0.9 else ["\n"]
    return "".join(made)


def _edit(chance: random.Random, text: str, letters: str, first: int = 0, last: int | None = None) -> str:
    """`text` after one person's edit somewhere in its lines `first` to `last`."""
    lines = text.splitlines(keepends=True)
    at = chance.randrange(first, len(lines) if last is None else last)
    kind = chance.choice(["line", "line", "word", "copy", "delete", "replace"])
    if kind == "line":
        lines.insert(at, _made_up_line(chance, letters))
    elif kind == "word":
        column = chance.randrange(len(lines[at]))
        lines[at] = lines[at][:column] + "".join(chance.choices(letters, k=5)) + lines[at][column:]
    elif kind == "copy":
        lines.insert(at, lines[at])
    elif kind == "delete":
        del lines[at]
    else:
        lines[at] = _made_up_line(chance, letters)
    return "".join(lines)


def _edits(chance: random.Random, text: str, letters: str) -> str:
    for _ in range(chance.randrange(1, 4)):
        text = _edit(chance, text, letters)
    return text


@with_and_without_time
def test_nothing_anybody_typed_is_ever_lost(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    """Both of them anywhere, over each other's edits too: every character
    each one typed is there afterwards, in the order they typed it."""
    monkeypatch.setattr(rooms, "MERGE_SECONDS", seconds)
    chance = random.Random(2)
    for _ in range(300):
        before = _made_up_text(chance)
        after, live = _edits(chance, before, WRITER), _edits(chance, before, MEMBER)
        said = _after(_room(live), Change(before=before, after=after))
        for letters, theirs in ((WRITER, after), (MEMBER, live)):
            typed = re.compile(f"[{letters}]")
            assert typed.findall(said) == typed.findall(theirs), (before, after, live, said)


def test_lines_added_all_over_by_both_are_each_there_once() -> None:
    """Around the few that were there before. Those few looked removed and
    typed again, among so much new, and came out twice."""
    chance = random.Random(6)
    for _ in range(300):
        lines = [f"{chance.choice(WORDS) * 3} {number}\n" for number in range(30)]
        before = lines[: chance.randrange(1, 6)]
        after, live = list(before), list(before)
        for number, line in enumerate(lines[len(before) :]):
            theirs = after if number % 2 else live
            theirs.insert(chance.randrange(len(theirs) + 1), line)
        change = Change(before="".join(before), after="".join(after))
        said = _after(_room("".join(live)), change).splitlines(keepends=True)
        assert sorted(said) == sorted(lines), (change, live, said)


@with_and_without_time
def test_a_room_nobody_typed_in_says_the_file(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    monkeypatch.setattr(rooms, "MERGE_SECONDS", seconds)
    chance = random.Random(3)
    for _ in range(300):
        before = _made_up_text(chance)
        after = _edits(chance, before, WRITER)
        assert _after(_room(before), Change(before=before, after=after)) == after


@with_and_without_time
def test_edits_apart_from_each_other_are_both_made(monkeypatch: pytest.MonkeyPatch, seconds: float) -> None:
    monkeypatch.setattr(rooms, "MERGE_SECONDS", seconds)
    chance = random.Random(4)
    for _ in range(300):
        top, bottom = _made_up_text(chance, 9), _made_up_text(chance, 9)
        between = "# they never meet here\n" * 3
        edited_top, edited_bottom = _edits(chance, top, WRITER), _edits(chance, bottom, MEMBER)
        said = _after(
            _room(top + between + edited_bottom),
            Change(before=top + between + bottom, after=edited_top + between + bottom),
        )
        assert said == edited_top + between + edited_bottom


@with_and_without_time
def test_one_person_s_typing_seen_at_two_moments_is_said_once(
    monkeypatch: pytest.MonkeyPatch, seconds: float
) -> None:
    """The room behind what was stored (a page saved as it closed) is caught
    up, and the room ahead of it is left alone."""
    monkeypatch.setattr(rooms, "MERGE_SECONDS", seconds)
    chance = random.Random(5)
    for _ in range(300):
        before = _made_up_text(chance)
        at = chance.randrange(len(before))
        typing = _made_up_text(chance, chance.randrange(1, 4))
        early = chance.randrange(1, len(typing) + 1)
        late = chance.randrange(early, len(typing) + 1)
        earlier, later = (before[:at] + typing[:end] + before[at:] for end in (early, late))
        assert _after(_room(earlier), Change(before=before, after=later)) == later
        assert _after(_room(later), Change(before=before, after=earlier)) == later


CODE = [
    "x = 1\n", "    y = 2\n", "for i in range(3):\n", "\n", "print(x)\n", "def f(a, b):\n",
    "    return a + b\n", "total = 0\n", "    total += n\n", 'names = ["ana", "bo"]\n',
]  # fmt: skip


def _type(chance: random.Random, text: str) -> str:
    """`text` with a line or a few, or a word, typed somewhere, in the words
    everybody uses."""
    at = chance.randint(0, len(text))
    lines = "".join(chance.choices(CODE, k=chance.randint(1, 3)))
    return text[:at] + chance.choice([lines, "abc", "x", " + 1"]) + text[at:]


def _rework(chance: random.Random, text: str) -> str:
    for _ in range(chance.randint(2, 4)):
        at = chance.randint(0, len(text))
        if chance.random() < 0.4:
            text = text[:at] + text[at + chance.randint(1, 20) :]
        else:
            text = _type(chance, text)
    return text


@pytest.mark.parametrize(
    ("work", "most_wrong"), [(_type, 0.01), (_rework, 0.04)], ids=["typed in one place", "reworked"]
)
def test_a_room_that_holds_the_change_already_is_left_alone(
    work: Callable[[random.Random, str], str], most_wrong: float
) -> None:
    """A page saved as it closed, or a store that raced its own note. Held as
    it was stored, always. With a key more typed since, nearly always: one in
    fifty of the reworked has two places in it that read alike, and says one twice.
    It was one in four."""
    chance = random.Random(7)
    wrong = 0
    for _ in range(400):
        before = "".join(chance.choices(CODE, k=chance.randint(3, 30)))
        after = work(chance, before)
        change = Change(before=before, after=after)
        assert _after(_room(after), change) == after
        wrong += _after(_room(after + "#"), change) != after + "#"
    assert wrong <= 400 * most_wrong


def test_but_for_the_lines_the_member_typed_in_it_says_what_was_stored() -> None:
    """Whatever the writer did, and wherever the member typed: every line the
    writer stored is there, in order, and any other is one the member typed in.
    The few it gets wrong are lines that are there twice, taken one for the
    other."""
    chance = random.Random(8)
    wrong = 0
    for _ in range(400):
        before = "".join(chance.choices(CODE, k=chance.randint(0, 25)))
        after = _rework(chance, before)
        live = before
        for _ in range(chance.randint(1, 3)):
            at = chance.randint(0, len(live))
            live = live[:at] + "".join(chance.choices(MEMBER, k=chance.randint(1, 6))) + live[at:]
        said = _after(_room(live), Change(before=before, after=after))
        assert re.findall(f"[{MEMBER}]", said) == re.findall(f"[{MEMBER}]", live)
        stored = after.split("\n")
        found = {0}  # how many of the stored lines may have been met so far
        for line in said.split("\n"):
            as_stored = re.sub(f"[{MEMBER}]", "", line)
            met = {count + 1 for count in found if stored[count : count + 1] == [as_stored]}
            found = met if as_stored == line else met | found
        wrong += len(stored) not in found
    assert wrong <= 400 * 0.01


STARTER = ["def solve(values):\n", "    # your code here\n", "    pass\n", "\n", "print(solve([1, 2]))\n"]


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ("assert values", "    total = sum(values)\n    return total\n"),
        ("print(values)", "    return sum(values)\n"),
        ("names = [n", "    result = []\n    result += values\n"),
    ],
)
def test_a_line_typed_over_the_one_the_tutor_replaces_stays_whole(typed: str, stored: str) -> None:
    """`assert` was found to hold the `ass` of the `pass` it was typed over,
    which went when the tutor replaced that line."""
    live = "".join([*STARTER[:2], f"    {typed}\n", *STARTER[3:]])
    after = "".join([STARTER[0], stored, *STARTER[3:]])
    said = _after(_room(live), Change("".join(STARTER), after))
    assert said == "".join([STARTER[0], stored, f"    {typed}\n", *STARTER[3:]])


def test_two_people_who_write_over_the_same_lines_have_each_line_whole() -> None:
    """In the words of ordinary code, which both use. One is still typing: what
    a stored line begins with could be that line, on its way."""
    chance = random.Random(10)

    def write(count: int) -> list[str]:
        names = "total count value values i x names result".split()
        return [
            chance.choice(
                ["{} = {} + 1", "{} += {}", "return {} * {}", "print({}, {})", "for {} in {}:", "assert {} == {}"]
            ).format(*chance.choices(names, k=2))
            for _ in range(count)
        ]

    for _ in range(1000):
        theirs = [f"    {line}\n" for line in write(chance.randint(1, 3))]
        *whole, last = write(chance.randint(1, 3))
        mine = [f"    {line}\n" for line in [*whole, last[: chance.randint(5, 14)].rstrip()]]
        after, live = (
            [*STARTER[: chance.choice([1, 2])], *lines, *STARTER[3:]] for lines in (theirs, mine)
        )
        said = _after(_room("".join(live)), Change("".join(STARTER), "".join(after)))
        there = said.splitlines(keepends=True)
        if any(line.startswith(mine[-1][:-1]) for line in theirs):
            del mine[-1]
        assert not {*theirs, *mine} - {*there}, (after, live, said)
        assert not {*there} - {*after, *live}, (after, live, said)


def test_a_word_typed_among_ordinary_code_stays_in_one_piece() -> None:
    """Both rewrite, delete and add lines made of the same words. A line one
    of them deleted was found in pieces of what the other had typed, and
    those pieces went with it: in one of seven of these, before."""
    chance = random.Random(9)
    for _ in range(300):
        before = [f"{_made_up_line(chance)[:-1]} {number}\n" for number in range(15)]
        after, live = (_edit_in_marked_words(chance, before, who) for who in "WM")
        said = _after(_room("".join(live)), Change("".join(before), "".join(after)))
        for word in re.findall(r"<\w+>", "".join(after + live)):
            assert said.count(word) == 1, (before, after, live, said)
        for line in before:
            if line in after and line in live:
                assert said.count(line) == 1, (before, after, live, said)


def _edit_in_marked_words(chance: random.Random, lines: list[str], who: str) -> list[str]:
    lines = list(lines)
    for number in range(chance.randint(1, 6)):
        at, word = chance.randrange(len(lines)), f"<{who}{number}>"
        kind = chance.choice(["add", "add", "word", "word", "delete", "replace"])
        if kind == "word":
            column = chance.randrange(len(lines[at]))
            lines[at] = lines[at][:column] + word + lines[at][column:]
        elif kind == "delete":
            del lines[at]
        else:
            lines[at : at + (kind == "replace")] = [_made_up_line(chance)[:-1] + word + "\n"]
    return lines
