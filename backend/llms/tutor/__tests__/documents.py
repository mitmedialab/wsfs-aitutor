"""The document kit: what the tutor is told with a question, and its tools.

No model and no database: what a question says of a document, and what
`read_file` answers, are made from what the question carried.
"""

import json
from uuid import uuid4

from llms.tutor import board, document, screen
from llms.tutor.contract import EditorView, ScreenFile, UserQuery

DECK = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?", "back": "Mitochondria"}]})


def test_a_document_is_given_as_its_text_and_in_words():
    description = document.describe_document("work/cells.cards", "cards", DECK, "Deck: Cells\n[0] front: What makes ATP?")
    assert "`work/cells.cards` (cards) as it was when they asked" in description
    assert "As their editor showed it:" in description and "[0] front: What makes ATP?" in description
    assert DECK in description
    assert "picture" not in description


def test_a_long_document_is_cut_and_says_where_to_read_on():
    description = document.describe_document("a.json", "json", "\n\n" + "x" * document.MOST_TEXT, "")
    assert "x" * (document.MOST_TEXT - 2) in description
    assert "x" * (document.MOST_TEXT - 1) not in description
    assert "…(cut in line 3: read_file with start_line reads on)" in description and "As their editor showed it" not in description


def test_all_that_is_said_of_the_longest_document_and_board_is_kept():
    """The tool loop keeps 32,000 characters of a result: what says it was cut is among them."""
    longest = document.describe_document("a.json", "json", "x" * 1_000_000, "y" * 1_000_000)
    assert len(longest) < 32_000 and "read_file with start_line reads on" in longest
    crowded = board.describe_board("a.board", {"items": [{"text": "x" * 100}] * 1_000})
    assert len(crowded) < 32_000 and "(cut: the board has more items" in crowded


def test_a_question_says_only_what_the_document_is_and_how_big():
    """Its format, its size, and its description's first two lines."""
    summary = document.brief("cards", DECK, "Deck: Cells -- for Friday\n1 cards; in boxes 1-5: 1, 0, 0, 0, 0\n\n[0] front: What makes ATP?")
    assert summary == (
        f"a structured document (cards), {len(DECK):,} characters of JSON"
        " -- Deck: Cells -- for Friday; 1 cards; in boxes 1-5: 1, 0, 0, 0, 0"
    )
    assert document.brief("json", "{}", "") == "a structured document (json), 2 characters of JSON"


def test_a_document_is_read_from_what_the_question_carried_and_its_picture_only_when_asked():
    deck = ScreenFile(
        entry=uuid4(),
        path="cells.cards",
        editor=EditorView(kind="cards", model_text=DECK, description="Deck: Cells", picture_sha256="a" * 64),
    )
    contents = screen.ScreenContents.from_query(UserQuery(message_id=uuid4(), text="?", files_on_screen=[deck]))
    words = contents.read(deck, picture=False)
    assert words["ok"] and DECK in words["text"] and "Deck: Cells" in words["text"]
    assert words["images"] == [] and words["data"] == {"entry": str(deck.entry)}
    with_picture = contents.read(deck, picture=True)
    assert with_picture["images"] == ["a" * 64] and "taken when they asked" in with_picture["text"]


def test_every_format_is_changed_with_the_same_five_operations():
    assert [tool.name for tool in document.TOOLS] == ["view_document", "edit_document"]
    edits = document.TOOLS[1].input_schema["properties"]["edits"]["items"]
    assert edits["properties"]["op"]["enum"] == ["set", "insert", "add", "remove", "move"]


def test_a_board_on_screen_brings_how_to_read_and_change_one():
    with_board, without = document.kit(True, {"cards", "board"}), document.kit(True, {"cards"})
    assert board.FORMAT in with_board.system and board.CHANGES in with_board.system
    assert "whiteboard" not in without.system.split("The formats:")[1]
    assert board.FORMAT in document.kit(False, {"board"}).system and board.CHANGES not in document.kit(False, {"board"}).system


def test_a_tutor_that_may_not_change_the_work_can_only_look():
    """With changes off (`TutorSettings.changes` is never), no edit_document,
    and nothing said about changing it."""
    read_only = document.kit(False)
    assert [tool.name for tool in read_only.tools] == ["view_document"]
    assert "edit_document" not in read_only.system
    with_changes = document.kit(True)
    assert [tool.name for tool in with_changes.tools] == ["view_document", "edit_document"]
    assert with_changes.system.startswith(read_only.system) and "edit_document" in with_changes.system
    # Each names the document it means when more than one is on screen.
    assert all("file_path" in tool.input_schema["properties"] for tool in with_changes.tools)


def test_the_kit_says_how_to_read_formats_not_how_to_teach():
    """Teaching is the course's (`briefing.DEFAULT_INSTRUCTIONS`, or TUTOR.md)."""
    for text in (document.kit(True).system,):
        assert "tutor, not" not in text and "ghost-writer" not in text and "Keep chat replies short" not in text
