"""What of an answer is kept, and how the rest is had again (`kept.py`).

An answer's words are kept once: the parts keep each stretch's length, and
the transcript cuts them from the answer's text again. A read of a file or of
a run keeps its first line and what it read by id, not what it said; asked
for again (`routes.read_tool_again`) it says what it said then, though the
file has changed and the program has run again since. A short result is kept
as it was. The model, replaying an earlier answer, is told the rest is not
kept.

A document's text inside a tool's result, and a file the tutor wrote inside
its call, are kept as the version of the file that has them, and put back
character for character; a text no version has is kept as it is.
"""

from dataclasses import replace
from uuid import UUID, uuid4

from sqlmodel import col, select

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from llms.tutor import kept
from llms.tutor import models as tutor
from llms.tutor.conversation import _replay_answer
from llms.tutor.__tests__.workspace_tools import _make_view, _student  # pyright: ignore[reportPrivateUsage]

LONG = "".join(f"value_{n:03d} = {n * 7}\n" for n in range(60))


async def find_nothing(entry: UUID, text: str) -> None:
    """No version of any file has the text."""


async def test_words_are_kept_by_length_and_long_reads_by_reference():
    parts = [
        {"type": "text", "text": "Let me look. "},
        {"type": "tool", "id": "c1", "name": "read_file", "input": {"path": "main.py"},
         "result": {"ok": True, "text": "main.py, lines 1-60 of 60:\n" + LONG, "images": [], "data": {"entry": "e", "version": "v"}}},
        {"type": "tool", "id": "c2", "name": "read_file", "input": {"path": "x.py"},
         "result": {"ok": True, "text": "x.py is empty.", "images": [], "data": None}},
        {"type": "tool", "id": "c3", "name": "write_file", "input": {"path": "tutor/a.md"},
         "result": {"ok": True, "text": "W" * 900, "images": [], "data": None}},
        {"type": "text", "text": "It divides by zero."},
    ]
    stored = await kept.keep(parts, find_nothing)
    assert stored[0] == {"type": "text", "length": 13} and stored[4] == {"type": "text", "length": 19}
    assert "text" not in stored[1]["result"] and stored[1]["result"]["head"] == "main.py, lines 1-60 of 60:"
    assert stored[2]["result"]["text"] == "x.py is empty.", "a short result is kept as it was"
    assert stored[3]["result"]["text"] == "W" * 900, "only reads are had again"

    back = kept.unkeep(stored, "Let me look. It divides by zero.")
    assert back is not None
    assert [one.get("text") for one in back if one["type"] == "text"] == ["Let me look. ", "It divides by zero."]
    assert back[1]["result"]["text"] == "main.py, lines 1-60 of 60:" and back[1]["result"]["by_reference"]

    [*_, replayed] = _replay_answer("Let me look. It divides by zero.", back[:2], iter(range(9)))  # pyright: ignore[reportPrivateUsage]
    assert "not kept" in replayed.text, "the model is told the rest is not kept"


async def test_words_an_answer_was_cut_off_in_are_given_back_too():
    stored = await kept.keep([{"type": "text", "text": "Let me look. "}], find_nothing)
    back = kept.unkeep(stored, "Let me look. It div")
    assert back == [{"type": "text", "text": "Let me look. "}, {"type": "text", "text": "It div"}]


async def test_a_read_kept_by_reference_says_again_what_it_said_then(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    main = await me.create("main.py", LONG)
    snapshot = await me.snapshot()
    run, answer = await me.submit(
        op="execute",
        id=str(main),
        snapshot=str(snapshot),
        outputs=[{"output_type": "stream", "name": "stdout", "text": "first run\n" * 60}],
        ok=True,
    )
    assert answer["rejected"] is False, answer

    message_id = uuid4()
    question = tutor.ChatQuestion(id=message_id, workspace_id=test_workspace.id, user_id=test_student.id, text="why?", snapshot=snapshot)
    test_session.add(question)
    await test_session.commit()
    view = replace(_make_view(test_workspace, test_student.id, snapshot), asked_at=question.timestamp)
    read = await view.read_file({"path": "main.py"})
    some_lines = {"path": "main.py", "start_line": 9, "end_line": 50}
    some = await view.read_file(some_lines)
    runs = await view.read_run_output({"path": "main.py"})
    words = "Here is why."
    test_session.add(
        tutor.ChatAnswer(
            message_id=message_id,
            workspace_id=test_workspace.id,
            user_id=test_student.id,
            text=words,
            parts=await kept.keep(
                [
                    {"type": "tool", "id": "r1", "name": "read_file", "input": {"path": "main.py"}, "result": read},
                    {"type": "tool", "id": "r2", "name": "read_run_output", "input": {"path": "main.py"}, "result": runs},
                    {"type": "tool", "id": "r3", "name": "read_file", "input": some_lines, "result": some},
                    {"type": "text", "text": words},
                ],
                view.find_saved_text,
            ),
        )
    )
    await test_session.commit()

    # Since: the file changed, and the program ran again.
    await me.write(main, "print('changed since')\n")
    later = await me.snapshot()
    await me.submit(
        op="execute", id=str(main), snapshot=str(later),
        outputs=[{"output_type": "stream", "name": "stdout", "text": "a later run\n"}], ok=True,
    )

    stored = (await test_session.exec(select(tutor.ChatAnswer).where(col(tutor.ChatAnswer.message_id) == message_id))).one()
    assert all("text" not in (one.get("result") or {}) for one in stored.parts or []), "neither read's text is kept"

    transcript = await test_client.get(f"/wsfs/workspaces/{test_workspace.id}/chat", headers=[test_student_header])
    [turn] = transcript.json()["turns"]
    assert turn["parts"][0]["result"]["text"].startswith("main.py, lines 1-60 of 60")
    assert turn["parts"][1]["result"]["text"].startswith("Run 1: main.py")
    assert turn["parts"][3] == {"type": "text", "text": words}

    at = f"/wsfs/workspaces/{test_workspace.id}/chat/{message_id}/tools"
    again = (await test_client.get(f"{at}/r1", headers=[test_student_header])).json()
    assert again["text"] == read["text"], "the file as the question's snapshot had it"
    assert (await test_client.get(f"{at}/r3", headers=[test_student_header])).json()["text"] == some["text"]
    printed = (await test_client.get(f"{at}/r2", headers=[test_student_header])).json()
    assert printed["text"] == runs["text"] and "a later run" not in printed["text"], "the runs it read, not the latest"

    assert (await test_client.get(f"{at}/nope", headers=[test_student_header])).status_code == 404
    nobody = await test_client.get(f"/wsfs/workspaces/{test_workspace.id}/chat/{uuid4()}/tools/r1", headers=[test_student_header])
    assert nobody.status_code == 404, "a question not theirs is no question"


DECK = '{"title": "Cells", "cards": [' + ", ".join(f'{{"id": "c{n}", "front": "Organelle {n}? 🧬"}}' for n in range(40)) + "]}"


async def test_a_file_written_and_since_added_to_is_kept_with_where_it_ended():
    """The version found may go on past what the call wrote."""
    wrote = "- a step\n" * 60
    version = uuid4()

    async def find_the_longer(_entry: UUID, text: str) -> kept.SavedText | None:
        return kept.find_text(version, wrote + "- one more\n", text)

    call = {"type": "tool", "id": "w", "name": "write_file", "input": {"path": "/tutor/a.md", "content": wrote},
            "result": {"ok": True, "text": "Wrote it.", "data": {"entry": str(uuid4())}}}
    [part] = await kept.keep([call], find_the_longer)
    assert "content" not in part["input"]
    assert part["result"]["data"]["version"] == str(version) and part["result"]["data"]["length"] == len(wrote)


async def test_a_document_in_a_result_is_kept_as_the_version_that_has_it_and_put_back_exactly(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
):
    """As it was when they asked, unsent typing included (`read_file`, of a document on screen);
    as it was after a change (`edit_document`); cut short for being long; and,
    when nobody saved it, whole."""
    me = await _student(test_session, test_client, test_student, test_student_header, test_workspace)
    deck = await me.create("cells.cards", DECK)
    asked = DECK.replace("Organelle 7?", "The seventh?")
    accepted = dict(me.versions[deck])
    await me.write(deck, asked, draft=True)
    snapshot = await me.snapshot()
    me.versions[deck] = accepted
    changed = DECK.replace("Organelle 3?", "Mitochondria?")
    await me.write(deck, changed)
    unsaved = DECK.replace("Organelle 5?", "Never sa")

    def result(before: str, document: str, after: str = "") -> dict:
        return {"ok": True, "text": before + document + after, "images": [], "data": {"entry": str(deck)}}

    results = {
        "asked": ("read_file", result("In words 🧬.\n```json\n", asked, "\n```\nThe picture is with this.")),
        "changed": ("edit_document", result("set cards[3].front: done\n\nJSON:\n", changed)),
        "cut": ("view_document", result("JSON:\n", changed[:900], "\n…(cut)")),
        "unsaved": ("view_document", result("JSON:\n", unsaved)),
    }
    view = _make_view(test_workspace, test_student.id, snapshot)
    parts = await kept.keep(
        [{"type": "tool", "id": id, "name": name, "input": {}, "result": given} for id, (name, given) in results.items()],
        view.find_saved_text,
    )
    for part in parts[:3]:
        kept_text = part["result"]["head"] + part["result"]["tail"]
        assert "text" not in part["result"] and "Organelle" not in kept_text, part
    assert "Organelle 1?" in str(parts[3]), "what no version has beyond where it differs is kept"

    question = tutor.ChatQuestion(id=uuid4(), workspace_id=test_workspace.id, user_id=test_student.id, text="?", snapshot=snapshot)
    test_session.add(question)
    await test_session.commit()
    test_session.add(tutor.ChatAnswer(message_id=question.id, workspace_id=test_workspace.id, user_id=test_student.id, text="", parts=parts))
    await test_session.commit()
    await me.write(deck, '{"title": "started over"}')
    for id, (_, given) in results.items():
        at = f"/wsfs/workspaces/{test_workspace.id}/chat/{question.id}/tools/{id}"
        assert (await test_client.get(at, headers=[test_student_header])).json()["text"] == given["text"], id
