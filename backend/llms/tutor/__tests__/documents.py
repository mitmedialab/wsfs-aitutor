"""The tutor with a structured document open: what it is told with a question.

No model and no database: `_with_document` with no picture touches neither.
"""

import json
from uuid import uuid4

from llms.tutor import document_tutor, routes
from llms.tutor import tutor as tutoring
from llms.tutor.contract import DocumentShown

DECK = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?", "back": "Mitochondria"}]})


def test_the_document_is_given_as_its_text_and_in_words():
    description = document_tutor.describe_document("work/cells.cards", "cards", DECK, "Deck: Cells\n[0] front: What makes ATP?", False)
    assert "`cells.cards` open (cards)" in description
    assert "As the editor shows it:" in description and "[0] front: What makes ATP?" in description
    assert DECK in description
    assert "picture" not in description


def test_a_long_document_is_cut_and_says_so():
    description = document_tutor.describe_document("a.json", "json", "x" * (document_tutor.MOST_TEXT + 10), "", True)
    assert "x" * document_tutor.MOST_TEXT in description
    assert "x" * (document_tutor.MOST_TEXT + 1) not in description
    assert "…(cut)" in description and "A picture of the editor" in description


def test_the_tools_are_carried_out_in_the_browser():
    names = [tool.name for tool in document_tutor.TOOLS]
    assert names == ["view_document", "edit_document", "run_python"]
    edits = document_tutor.TOOLS[1].input_schema["properties"]["edits"]["items"]
    assert edits["properties"]["op"]["enum"] == ["set", "insert", "add", "remove", "move"]


async def test_the_prompt_says_the_document_after_the_system_prompts_and_with_the_question():
    conversation = [
        tutoring.Said(role="system", text="You are a tutor."),
        tutoring.Said(role="user", text="earlier"),
        tutoring.Said(role="assistant", text="reply"),
        tutoring.Said(role="user", text="Make me two more cards"),
    ]
    document = DocumentShown(entry=uuid4(), path="cells.cards", format="cards", text=DECK, description="Deck: Cells")
    out = await routes._with_document(None, conversation, document, uuid4())  # type: ignore[arg-type]
    assert [one.role for one in out] == ["system", "system", "user", "assistant", "user"]
    assert out[1].text == document_tutor.DOCUMENT_SYSTEM
    assert out[-1].text.startswith("Make me two more cards\n\n")
    assert DECK in out[-1].text
