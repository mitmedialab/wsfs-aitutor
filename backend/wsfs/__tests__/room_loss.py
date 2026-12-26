"""Judging a room the service gave back older, emptier or not at all, from its
text and its file's history alone (`room_loss.bring_forward`), and putting back what
a copy of it holds (`room_loss.put_back`). Pure: see `lost_rooms.py` for the keeper.
"""

from __future__ import annotations

import random
from datetime import UTC, datetime, timedelta

import pytest
from pycrdt import Doc, Text

from wsfs.minted import mint
from wsfs.room_loss import as_in_order, bring_forward, build_first_update, clients_of, put_back, text_in
from wsfs.rooms import CONTENT, StoredFile

HISTORY = ["", "def f():\n    pass\n", "def f():\n    x = 1\n", "def f():\n    x = 1\n    return x\n"]
"""The file's versions, oldest first."""

NOW, OLDER = HISTORY[-1], HISTORY[-2::-1]


@pytest.mark.parametrize(
    ("said", "should_say"),
    [
        pytest.param("def f():\n    x = 1\n    ret", NOW, id="part way to the newest"),
        pytest.param("def f():\n    x = 1\n", NOW, id="an older version"),
        pytest.param("def f():\n    x ", NOW, id="part way to an older one, over what it replaced"),
        pytest.param("def f():\n    xpass\n", NOW, id="replaced from the front"),
        pytest.param("def f():\n    pas\n", NOW, id="part of what was deleted"),
        pytest.param("", NOW, id="nothing at all"),
        pytest.param(NOW + "print(f())\n", NOW + "print(f())\n", id="ahead"),
        pytest.param("def f(a):\n    x = 1\n    return x\n", "def f(a):\n    x = 1\n    return x\n", id="ahead, in the middle"),
        pytest.param("def f():\n    return x\n", "def f():\n    return x\n", id="ahead, by a deletion"),
        pytest.param("# by hand\ndef f():\n    x = 1\n", "# by hand\n" + NOW, id="behind, and typed in"),
    ],
)
def test_a_room_is_judged_by_its_file_s_history(said: str, should_say: str) -> None:
    assert bring_forward(said, NOW, OLDER) == should_say


@pytest.mark.parametrize("new", ["    return r\n", "    return 3.14 * r * r\n", "    return math.pi * r ** 2  # by Ana\n"])
@pytest.mark.parametrize("left", ["", "    pass  # yo", "here\n"])
def test_a_line_typed_in_place_of_another_is_missed_whatever_letters_they_share(new: str, left: str) -> None:
    """The service had written the room down when the old line was going, or gone,
    and the new one had yet to be typed."""
    above, old, below = "# Ana\ndef area(r):\n", "    pass  # your code here\n", "# period 3\n"
    now = above + new + below
    assert bring_forward(above + left + below, now, [above + old + below, "def area(r):\n" + old]) == now


_MEAN = (
    "def mean(values):\n    total = 0\n    for value in values:\n        total = total + value\n"
    "    return total / len(values)\n\nprint(mean([1, 2, 3]))\n"
)


@pytest.mark.parametrize(
    ("typed", "at"),
    [
        ("print(1)\n", "above"),
        ("print(1)\n", "below"),
        ("total = 0\n", "above"),
        ("for v in values:\n    print(v)\n", "below"),
    ],
)
def test_what_somebody_typed_is_kept_though_its_letters_are_in_what_the_room_lacks(typed: str, at: str) -> None:
    """The room lacks the function the file has just been stored with, and has a
    line of somebody else's that no version says yet."""
    starter = "import math\n\n"
    said = typed + starter if at == "above" else starter + typed
    brought = bring_forward(said, starter + _MEAN, [starter])
    assert sorted(brought.splitlines()) == sorted((starter + _MEAN + typed).splitlines())


def test_a_function_half_typed_or_half_deleted_is_not_said_beside_itself() -> None:
    starter, rest = "import math\n\n", "area(2)\n"
    whole = starter + _MEAN + rest
    for n in range(len(_MEAN)):
        for left in (_MEAN[:n], _MEAN[n:]):
            assert bring_forward(starter + left + rest, starter + rest, [whole]) == starter + rest
        assert bring_forward(starter + _MEAN[:n] + rest, whole, [starter + rest]) == whole


def test_typing_read_back_at_any_moment_is_brought_to_the_file() -> None:
    """A person types at one place after another, and the file is stored every
    few keystrokes. Whichever moment the room comes back at, the file's own
    text is what it is brought to."""
    for seed in range(60):
        rng = random.Random(seed)
        text, at, moments, stored = "alpha\nbeta\ngamma\n", 6, list[tuple[str, int]](), list[str]()
        stored.append(text)
        for _ in range(60):
            if rng.random() < 0.15:
                at = rng.randint(0, len(text))
            text, at = text[:at] + (key := rng.choice("abc xyz(\n")) + text[at:], at + len(key)
            moments.append((text, len(stored)))
            if rng.random() < 0.2:
                stored.append(text)
        stored.append(text)
        for said, reached in moments:
            assert bring_forward(said, text, stored[-2::-1]) == text, (seed, reached, said)


def _minted(*saves: tuple[int, str]) -> list[StoredFile]:
    """Saves in the order they landed, each with the minute it was made in; newest first."""
    at = datetime(2026, 1, 5, 10, tzinfo=UTC)
    return [StoredFile(text=text, version=str(mint(at + timedelta(minutes=m)))) for m, text in saves][::-1]


@pytest.mark.parametrize(
    ("saves", "whole"),
    [
        pytest.param([(1, "a\nb\n"), (2, "a\n")], "a\n", id="a deletion, in order"),
        pytest.param([(1, "a\n"), (3, "a\nb\n"), (2, "a\nc\n")], "a\nb\nc\n", id="a late save took nothing out"),
        pytest.param([(1, "a\nx\n"), (4, "a\nx\nb\n"), (2, "a\n")], "a\nb\n", id="but what its author deleted"),
        pytest.param(
            [(1, "a\n"), (4, "a\nb\n"), (2, "a\nc\n"), (3, "a\nc\nd\n")], "a\nb\nc\nd\n", id="several from one queue"
        ),
        pytest.param(
            [(1, "a\n"), (3, "a\nb\n"), (2, "a\nc\n"), (4, "a\nc\ntutor\n")],
            "a\nb\nc\ntutor\n",
            id="written on what a late save left",
        ),
        pytest.param(
            [(1, "a\n"), (3, "a\nb\n"), (2, "a\nc\n"), (4, "a\nb\nc\nd\n")], "a\nb\nc\nd\n", id="then stored whole"
        ),
    ],
)
def test_a_late_save_is_read_as_what_its_author_did(saves: list[tuple[int, str]], whole: str) -> None:
    assert sorted(as_in_order(_minted(*saves))[0].splitlines()) == sorted(whole.splitlines())


def test_versions_that_say_no_time_are_read_as_they_landed() -> None:
    versions = [StoredFile(text=text, version=f"v{n}") for n, text in enumerate(OLDER)]
    assert as_in_order(versions) == OLDER


def test_a_seed_is_the_same_document_each_time_and_another_s_is_not() -> None:
    first = build_first_update("a\n", entry="e", version="v")
    assert first == build_first_update("a\n", entry="e", version="v")
    assert text_in(put_back(first, first)[0]) == "a\n"
    other = build_first_update("a\n", entry="e", version="w")
    assert clients_of(first) != clients_of(other)


def test_what_a_copy_holds_is_put_back_once_deletions_too() -> None:
    doc = Doc()
    doc[CONTENT] = Text("one\ntwo\n")
    early = doc.get_update()
    del doc[CONTENT][0:4]
    doc[CONTENT] += "three\n"
    kept = doc.get_update()

    whole, lost = put_back(early, kept)
    assert text_in(whole) == "two\nthree\n"
    assert lost is not None and text_in(put_back(early, lost)[0]) == "two\nthree\n"
    assert put_back(whole, kept) == (whole, None)
    assert clients_of(b"") == set() != clients_of(early)
