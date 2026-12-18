"""Where the person is when they ask (`screen.py`): what a question carries up
front, and the tools that fetch the rest.

A question says where the person is in a few lines -- their files, what is
open and in front, a line about each thing on screen -- and nothing of what
is in them, but for a small board or document, which goes whole, and the
picture of a board with handwriting on it (`chosen`). The tutor fetches the
rest: a file with `read_file` (an image as its picture), a board with
`read_board`, a document with `read_document`, and the picture taken when
they asked with either of those two.

Files are made the way a client makes them, through the transactions route,
and read through a question's `TutorView`, as in `workspace_tools.py`.
"""

from __future__ import annotations

import hashlib
import io
import json
from uuid import UUID, uuid4

from PIL import Image as Pillow

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import board, briefing, screen
from llms.tutor.__tests__.workspace_tools import BUGGY, _Client, _looking, _student
from llms.tutor.contract import Asking, Attaching, BoardShown, DocumentShown
from wsfs.backend import get_backend
from wsfs.minted import mint

STEPS = {"id": "shape:s", "type": "steps", "steps": [{"latex": "2x = 4", "check": "✓"}]}
INK = {"id": "shape:i", "type": "ink", "x": 10, "y": 20, "w": 90, "h": 80}
SUMMARY = {"viewport": {"x": 0, "y": 0, "w": 800, "h": 600}, "items": [INK, STEPS, {**INK, "id": "shape:j"}]}


def _png() -> bytes:
    out = io.BytesIO()
    Pillow.new("RGB", (8, 8), "white").save(out, format="PNG")
    return out.getvalue()


# -- a board ---------------------------------------------------------------------------


def test_a_board_is_said_by_how_many_items_of_each_kind():
    assert board.brief(SUMMARY) == "3 items: 2 ink (handwriting: only the picture shows it), 1 steps"
    assert board.brief({"items": []}) == "empty"
    assert board.brief({}) == "empty"


def test_read_board_answers_from_what_the_question_carried_with_the_picture_only_when_asked():
    carried = screen.Carried(board=BoardShown(path="work/algebra.board", summary=SUMMARY, picture="c" * 64))
    assert set(carried.server_tools()) == {"read_board"}

    items = carried.read_board({})
    assert items["ok"] and "`algebra.board` as it was when they asked" in items["text"]
    assert json.dumps(STEPS, ensure_ascii=False, separators=(",", ":")) in items["text"]
    assert items["images"] == []

    seen = carried.read_board({"picture": True})
    assert seen["images"] == ["c" * 64] and "The picture of the whole board, taken when they asked" in seen["text"]

    empty = screen.Carried(board=BoardShown(path="blank.board", summary={"items": []})).read_board({"picture": True})
    assert empty["images"] == [] and "the board was empty" in empty["text"]
    assert screen.Carried().read_board({})["ok"] is False


# -- where they are ----------------------------------------------------------------------


async def test_a_question_says_where_they_are_and_not_what_is_in_their_files(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """Their files, each with its size and the first line that says what it
    is; the one in front first, with what its editor shows and how its run
    ended; a document by what it is and how big; and the tabs behind."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    await me.create("notes.md", "# Loops\n\nWhat only reading this file shows.\n")
    await me.create("data.json", '{\n  "a": 1\n}\n')
    deck_text = json.dumps({"title": "Cells", "cards": [{"id": "a", "front": "What makes ATP?"}]})
    deck = await me.create("cells.cards", deck_text)
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stderr", "text": "Traceback:\nZeroDivisionError: division by zero\n"}],
        ok=False,
    )
    assert answer["rejected"] is False, answer

    asking = Asking(
        message=mint(),
        text="why does it crash?",
        snapshot=snapshot,
        attached=[Attaching(entry=main, path="main.py", seen="cursor on line 4", executions=[run])],
        document=DocumentShown(
            entry=deck, path="cells.cards", format="cards", text=deck_text, description="Deck: Cells\n1 cards\n\n[0] front: What makes ATP?"
        ),
        front="main.py",
        open_behind=["notes.md", "main.py"],
    )
    where = await screen.where(_looking(test_workspace, test_student.id, snapshot), asking)

    assert where.splitlines() == [
        "[Where they are, as they asked. Read what you need with your tools.]",
        "The workspace as it was when the student asked: 4 files.",
        f"  cells.cards  ({len(deck_text)} bytes)",
        "  data.json  (13 bytes)",
        f"  main.py  ({len(BUGGY)} bytes) -- def average(xs):",
        "  notes.md  (44 bytes) -- Loops",
        "On their screen (read_file reads these as they had them; read_run_output, what their runs printed):",
        "- main.py (in front), 4 lines -- cursor on line 4",
        "  its terminal shows 1 run; the latest raised: ZeroDivisionError: division by zero",
        f"- cells.cards, a structured document (cards), {len(deck_text)} characters of JSON -- Deck: Cells; 1 cards."
        " read_document reads it as they had it, in words and as its JSON; with picture: true,"
        " also the picture of their editor then.",
        "Open in tabs behind those: notes.md",
    ], where
    assert "What only reading" not in where and "What makes ATP?" not in where and "return sum" not in where


async def test_the_document_in_front_comes_first_and_nothing_open_is_said(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)
    shown = BoardShown(path="algebra.board", summary=SUMMARY)
    asking = Asking(
        message=mint(), text="?", snapshot=snapshot, attached=[Attaching(entry=main, path="main.py")], board=shown, front="algebra.board"
    )
    lines = (await screen.where(looking, asking)).splitlines()
    assert lines[-2].startswith("- algebra.board (in front), a whiteboard, 3 items: 2 ink"), lines
    assert lines[-1] == "- main.py, 4 lines"

    nothing = await screen.where(looking, Asking(message=mint(), text="?", snapshot=snapshot))
    assert nothing.splitlines()[-1] == "Nothing of theirs is open on their screen."


async def test_up_front_is_where_they_are_and_not_what_the_tools_fetch(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """With only files on screen, the question names them, and no more."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)
    asking = Asking(message=mint(), text="?", snapshot=snapshot, attached=[Attaching(entry=main, path="main.py")])
    sent = await screen.up_front(looking, asking)
    assert sent.text == await screen.where(looking, asking) and sent.images == ()
    assert "return sum" not in sent.text


# -- what goes whole -----------------------------------------------------------------


def _notes(count: int, ink: bool = False, picture: str | None = None) -> BoardShown:
    """A board of `count` sticky notes, and a stroke of handwriting if `ink`."""
    notes = [
        {"id": f"shape:n{n}", "type": "note", "x": 0, "y": 220 * n, "w": 200, "h": 200, "text": f"Note {n}: d/dx x^{n} = {n}x^{n - 1}"}
        for n in range(count)
    ]
    summary = {"viewport": {"x": 0, "y": 0, "w": 800, "h": 600}, "items": [*notes, *([INK] if ink else [])]}
    return BoardShown(path="algebra.board", summary=summary, picture=picture)


def _deck(cards: int, picture: str | None = None) -> DocumentShown:
    """A deck of `cards` flashcards, as its editor sends it."""
    deck = {"title": "Cells", "cards": [{"id": f"c{n}", "front": f"What does organelle {n} do?", "back": "It works."} for n in range(cards)]}
    description = "Deck: Cells\n" + "\n".join(f"[{n}] front: What does organelle {n} do?" for n in range(cards))
    return DocumentShown(entry=uuid4(), path="cells.cards", format="cards", text=json.dumps(deck), description=description, picture=picture)


def test_the_rule_sends_a_small_board_or_document_whole_and_the_picture_of_handwriting():
    """Whole when what its read tool answers is at most `MOST_UP_FRONT`
    characters; the board's picture when it holds handwriting, whatever its
    size; and nothing else."""
    small, large = screen.Carried(board=_notes(3)), screen.Carried(board=_notes(200))
    assert len(small.board_text()) <= screen.MOST_UP_FRONT < len(large.board_text())
    assert screen.chosen(small) == screen.Chosen(board_items=True)
    assert screen.chosen(screen.Carried(board=_notes(3, picture="f" * 64))) == screen.Chosen(board_items=True)
    assert screen.chosen(large) == screen.NOTHING_WHOLE

    assert screen.chosen(screen.Carried(board=_notes(3, ink=True, picture="f" * 64))) == screen.Chosen(
        board_items=True, board_picture=True
    )
    assert screen.chosen(screen.Carried(board=_notes(200, ink=True, picture="f" * 64))) == screen.Chosen(board_picture=True)
    assert screen.chosen(screen.Carried(board=_notes(3, ink=True))) == screen.Chosen(board_items=True)  # no picture taken
    assert screen.chosen(screen.Carried(board=_notes(0, picture="f" * 64))) == screen.NOTHING_WHOLE  # empty

    small_deck, large_deck = screen.Carried(document=_deck(3, "a" * 64)), screen.Carried(document=_deck(200))
    assert len(small_deck.document_text()) <= screen.MOST_UP_FRONT < len(large_deck.document_text())
    assert screen.chosen(small_deck) == screen.Chosen(document=True)
    assert screen.chosen(large_deck) == screen.NOTHING_WHOLE

    # A document goes with a question only when no board does.
    both = screen.Carried.of(Asking(message=mint(), text="?", board=_notes(1), document=_deck(1)))
    assert both.document is None and screen.chosen(both) == screen.Chosen(board_items=True)


async def _stored_picture(me: _Client, client: TestClient, header: tuple[str, str]) -> str:
    """A picture of the board, stored as the browser stores one as the person asks: one of the workspace's loose blobs."""
    data = _png()
    digest = hashlib.sha256(data).hexdigest()
    stored = await client.put(
        f"{me.at}/assets/{digest}?purpose=board", content=data, headers=[header, ("content-type", "image/png")]
    )
    assert stored.json()["rejected"] is False, stored.text
    return digest


async def test_a_small_board_goes_with_the_question_as_read_board_answers_and_a_large_one_is_a_line(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    small = Asking(message=mint(), text="?", snapshot=snapshot, board=_notes(3, picture=digest))
    sent = await screen.up_front(looking, small)
    assert screen.Carried.of(small).board_text() in sent.text
    assert "[Everything on the board, as read_board gives it.]" in sent.text
    assert (
        "- algebra.board, a whiteboard, 3 items: 3 note. Everything on it is below, as they had it;"
        " read_board with picture: true shows the picture of the board then." in sent.text
    )
    assert sent.images == ()  # no handwriting: the picture waits for read_board

    large = Asking(message=mint(), text="?", snapshot=snapshot, board=_notes(200, picture=digest))
    sent = await screen.up_front(looking, large)
    assert "shape:n1" not in sent.text and "Note 1" not in sent.text and sent.images == ()
    assert (
        "- algebra.board, a whiteboard, 200 items: 200 note. read_board reads them as they had them;"
        " with picture: true, also the picture of the board then." in sent.text
    )


async def test_handwriting_brings_the_picture_of_the_board_with_the_question(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """The picture is the only place handwriting can be read, so it goes up
    front -- when the workspace holds it, as a tool's picture must be."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    sent = await screen.up_front(looking, Asking(message=mint(), text="?", snapshot=snapshot, board=_notes(1, ink=True, picture=digest)))
    [picture] = sent.images
    assert picture.data == _png() and picture.mime == "image/png"
    assert (
        "- algebra.board, a whiteboard, 2 items: 1 ink (handwriting: only the picture shows it), 1 note."
        " Everything on it is below, as they had it; the picture of the board taken when they asked is with this question."
        in sent.text
    )
    assert '"type":"ink"' in sent.text

    sent = await screen.up_front(looking, Asking(message=mint(), text="?", snapshot=snapshot, board=_notes(200, ink=True, picture=digest)))
    assert len(sent.images) == 1 and "shape:n1" not in sent.text
    assert "read_board reads them as they had them; the picture of the board taken when they asked is with this question." in sent.text

    # A picture the workspace does not hold is not shown, and not said to be.
    sent = await screen.up_front(looking, Asking(message=mint(), text="?", snapshot=snapshot, board=_notes(1, ink=True, picture="d" * 64)))
    assert sent.images == () and "is with this question" not in sent.text
    assert "read_board with picture: true shows the picture of the board then." in sent.text


async def test_a_small_document_goes_with_the_question_as_read_document_answers_and_a_large_one_is_a_line(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    await me.create("main.py", BUGGY)
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)
    digest = await _stored_picture(me, test_client, test_student_header)

    small = Asking(message=mint(), text="?", snapshot=snapshot, document=_deck(3, picture=digest))
    sent = await screen.up_front(looking, small)
    assert screen.Carried.of(small).document_text() in sent.text
    assert "[The document, as read_document gives it.]" in sent.text
    assert (
        "It is below, in words and as its JSON, as they had it; read_document with picture: true"
        " shows the picture of their editor then." in sent.text
    )
    assert sent.images == ()  # the editor's picture waits for read_document

    large = Asking(message=mint(), text="?", snapshot=snapshot, document=_deck(200, picture=digest))
    sent = await screen.up_front(looking, large)
    assert "organelle 1 do" not in sent.text and sent.images == ()
    assert "- cells.cards, a structured document (cards)," in sent.text
    assert "read_document reads it as they had it, in words and as its JSON" in sent.text


# -- an image file --------------------------------------------------------------------------


async def _picture_in(me: _Client, client: TestClient, header: tuple[str, str], name: str) -> tuple[UUID, str]:
    """An image file, made as a client makes one: its bytes stored first, then the file naming them."""
    data = _png()
    digest = hashlib.sha256(data).hexdigest()
    stored = await client.put(f"{me.at}/blobs/{digest}", content=data, headers=[header])
    assert stored.json()["rejected"] is False, stored.text
    entry = mint()
    version, answer = await me.submit(
        op="create",
        id=str(entry),
        type="file",
        name=name,
        content={"type": "binary", "hash": digest, "size": len(data), "mime": "image/png"},
    )
    assert answer["rejected"] is False, answer
    me.versions[entry] = {
        key: str(version) for key in ("name_version", "parent_version", "deleted_version", "content_version")
    }
    return entry, digest


async def test_an_image_on_screen_is_named_and_read_file_shows_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    entry, digest = await _picture_in(me, test_client, test_student_header, "plot.png")
    snapshot = await me.snapshot()
    looking = _looking(test_workspace, test_student.id, snapshot)

    where = await screen.where(looking, Asking(message=mint(), text="?", snapshot=snapshot, attached=[Attaching(entry=entry, path="plot.png")]))
    assert "- plot.png, a picture (image/png): read_file shows it to you" in where

    read = await looking.read_file({"path": "plot.png"})
    assert read["ok"] and read["images"] == [digest], read
    assert read["text"].startswith("plot.png, a picture (image/png,")

    # Shown only when a workspace of the question's holds it.
    [shown] = await briefing.pictures(get_backend(), [test_workspace.id], [digest])
    assert shown["type"] == "image_url" and shown["image_url"]["url"].startswith("data:image/png;base64,")
    assert await briefing.pictures(get_backend(), [uuid4()], [digest]) == []
