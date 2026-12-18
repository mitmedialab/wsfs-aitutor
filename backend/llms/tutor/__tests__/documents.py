"""The document kit: what the tutor is told with a question, and its tools.

No model and no database: `_with_document` with no picture touches neither.
"""

import json
from uuid import uuid4

from llms.tutor import briefing, document
from llms.tutor import tutor as tutoring
from llms.tutor.contract import DocumentShown

DECK = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?", "back": "Mitochondria"}]})


def test_the_document_is_given_as_its_text_and_in_words():
    description = document.describe_document("work/cells.cards", "cards", DECK, "Deck: Cells\n[0] front: What makes ATP?", False)
    assert "`cells.cards` open (cards)" in description
    assert "As the editor shows it:" in description and "[0] front: What makes ATP?" in description
    assert DECK in description
    assert "picture" not in description


def test_a_long_document_is_cut_and_says_so():
    description = document.describe_document("a.json", "json", "x" * (document.MOST_TEXT + 10), "", True)
    assert "x" * document.MOST_TEXT in description
    assert "x" * (document.MOST_TEXT + 1) not in description
    assert "…(cut)" in description and "A picture of the editor" in description


def test_the_tools_are_carried_out_in_the_browser():
    names = [tool.name for tool in document.TOOLS]
    assert names == ["view_document", "edit_document"]
    edits = document.TOOLS[1].input_schema["properties"]["edits"]["items"]
    assert edits["properties"]["op"]["enum"] == ["set", "insert", "add", "remove", "move"]


def test_a_tutor_that_may_not_change_the_work_can_only_look():
    """With changes off (`TutorSettings.changes` is never), no edit_document,
    and nothing said about changing it."""
    looking = document.kit(False)
    assert [tool.name for tool in looking.tools] == ["view_document"]
    assert "edit_document" not in looking.system
    changing = document.kit(True)
    assert [tool.name for tool in changing.tools] == ["view_document", "edit_document"]
    assert changing.system.startswith(looking.system) and "edit_document" in changing.system


def test_the_kit_says_how_to_read_formats_not_how_to_teach():
    """Teaching is the course's (`briefing.DEFAULT_TEACHING`, or TUTOR.md)."""
    for text in (document.kit(True).system,):
        assert "tutor, not" not in text and "ghost-writer" not in text and "Keep chat replies short" not in text


async def test_the_document_goes_with_the_question():
    conversation = [
        tutoring.Said(role="system", text="You are a tutor."),
        tutoring.Said(role="user", text="earlier"),
        tutoring.Said(role="assistant", text="reply"),
        tutoring.Said(role="user", text="Make me two more cards"),
    ]
    shown = DocumentShown(entry=uuid4(), path="cells.cards", format="cards", text=DECK, description="Deck: Cells")
    out = await briefing._with_document(None, conversation, shown, uuid4())  # type: ignore[arg-type]
    assert [one.role for one in out] == ["system", "user", "assistant", "user"]
    assert out[-1].text.startswith("Make me two more cards\n\n")
    assert DECK in out[-1].text
