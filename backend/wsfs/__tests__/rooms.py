"""What a room owes its file (`plan`), and how a change is carried into a
room that has moved on since (`build_carry_update`).

Pure: the room is a pycrdt document built here, the file is two strings.
`keeper.py` checks the same rules through the keeper and each service.
"""

from __future__ import annotations

from pycrdt import Doc, Text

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
