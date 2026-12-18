"""The document kit: what the tutor is told with a question, and its tools.

No model and no database: what a question says of a document, and what
`read_document` answers, are made from what the question carried.
"""

import json
from uuid import uuid4

from llms.tutor import document, screen
from llms.tutor.contract import EditorView, ScreenFile, UserQuery

DECK = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?", "back": "Mitochondria"}]})


def test_read_document_gives_it_as_its_text_and_in_words():
    description = document.describe_document("work/cells.cards", "cards", DECK, "Deck: Cells\n[0] front: What makes ATP?")
    assert "`work/cells.cards` (cards) as it was when they asked" in description
    assert "As their editor showed it:" in description and "[0] front: What makes ATP?" in description
    assert DECK in description
    assert "picture" not in description


def test_a_long_document_is_cut_and_says_so():
    description = document.describe_document("a.json", "json", "x" * (document.MOST_TEXT + 10), "")
    assert "x" * document.MOST_TEXT in description
    assert "x" * (document.MOST_TEXT + 1) not in description
    assert "…(cut)" in description and "As their editor showed it" not in description


def test_a_question_says_only_what_the_document_is_and_how_big():
    """Its format, its size, and its description's first two lines."""
    summary = document.brief("cards", DECK, "Deck: Cells -- for Friday\n1 cards; in boxes 1-5: 1, 0, 0, 0, 0\n\n[0] front: What makes ATP?")
    assert summary == (
        f"a structured document (cards), {len(DECK):,} characters of JSON"
        " -- Deck: Cells -- for Friday; 1 cards; in boxes 1-5: 1, 0, 0, 0, 0"
    )
    assert document.brief("json", "{}", "") == "a structured document (json), 2 characters of JSON"


def _contents(*files: ScreenFile) -> screen.ScreenContents:
    return screen.ScreenContents.from_query(UserQuery(message_id=uuid4(), text="?", files_on_screen=list(files)))


def test_read_document_answers_from_what_the_question_carried_with_the_picture_only_when_asked():
    deck = ScreenFile(
        entry=uuid4(),
        path="cells.cards",
        editor=EditorView(kind="cards", model_text=DECK, description="Deck: Cells", picture_sha256="a" * 64),
    )
    contents = _contents(deck)
    assert set(contents.server_tools()) == {"read_document"}

    words = contents.read_document({})
    assert words["ok"] and DECK in words["text"] and "Deck: Cells" in words["text"]
    assert words["images"] == []

    with_picture = contents.read_document({"picture": True})
    assert with_picture["images"] == ["a" * 64] and "taken when they asked" in with_picture["text"]

    without_picture = _contents(deck.model_copy(update={"editor": deck.editor.model_copy(update={"picture_sha256": None})}))
    answer = without_picture.read_document({"picture": True})
    assert answer["images"] == [] and "No picture was taken" in answer["text"]
    assert screen.ScreenContents().read_document({})["ok"] is False


def test_two_documents_side_by_side_are_each_read_by_file_path():
    notes = json.dumps({"title": "Reading", "paragraphs": ["Only in the reading."]})
    contents = _contents(
        ScreenFile(entry=uuid4(), path="week-1/cells.cards", editor=EditorView(kind="cards", model_text=DECK)),
        ScreenFile(entry=uuid4(), path="week-1/notes.reading", editor=EditorView(kind="reading", model_text=notes)),
    )
    assert "Only in the reading." in contents.read_document({"file_path": "notes.reading"})["text"]
    assert "What makes ATP?" in contents.read_document({"file_path": "week-1/cells.cards"})["text"]
    refused = contents.read_document({})
    assert refused["ok"] is False and refused["text"] == (
        "More than one document is on their screen: week-1/cells.cards, week-1/notes.reading."
        " Name the one you mean with file_path."
    )


def test_the_tools_read_what_was_asked_about_and_look_and_edit_in_the_browser():
    names = [tool.name for tool in document.TOOLS]
    assert names == ["read_document", "view_document", "edit_document"]
    edits = document.TOOLS[2].input_schema["properties"]["edits"]["items"]
    assert edits["properties"]["op"]["enum"] == ["set", "insert", "add", "remove", "move"]


def test_a_tutor_that_may_not_change_the_work_can_only_look():
    """With changes off (`TutorSettings.changes` is never), no edit_document,
    and nothing said about changing it."""
    read_only = document.kit(False)
    assert [tool.name for tool in read_only.tools] == ["read_document", "view_document"]
    assert "edit_document" not in read_only.system
    with_changes = document.kit(True)
    assert [tool.name for tool in with_changes.tools] == ["read_document", "view_document", "edit_document"]
    assert with_changes.system.startswith(read_only.system) and "edit_document" in with_changes.system
    # Each names the document it means when more than one is on screen.
    assert all("file_path" in tool.input_schema["properties"] for tool in with_changes.tools)


def test_the_kit_says_how_to_read_formats_not_how_to_teach():
    """Teaching is the course's (`briefing.DEFAULT_INSTRUCTIONS`, or TUTOR.md)."""
    for text in (document.kit(True).system,):
        assert "tutor, not" not in text and "ghost-writer" not in text and "Keep chat replies short" not in text
