"""Which editors a deployment offers (`EDITORS`, `routes/editors.py`).

- unset, or `all`, offers every one, as before there was a list;
- a list offers its names, in one order, and ignores a name there is none of;
- every route that opens a workspace tells the page, so the page decides
  before any file opens;
- the whiteboard's Desmos tool is offered only where boards are;
- a question with a notebook on screen tells the tutor how to read a
  notebook, not a beat or a molecule.
"""

import pytest
from fastapi import status

from conftest import TestClient, TestSession
from llms.tutor import document
from routes import editors
from routes.__tests__.filesystems import a_course, someone, tables
from utils.base58 import encode_uuid


def test_unset_or_all_offers_every_editor():
    assert editors.parse(None) is None
    assert editors.parse("all") is None
    assert editors.parse(" ALL ") is None


def test_a_list_offers_its_names_in_one_order():
    assert editors.parse("reading, notebook") == ["notebook", "reading"]
    assert editors.parse("Notebook,notebook,") == ["notebook"]
    assert editors.parse("markdown,json,notebook") == ["notebook", "json", "markdown"]
    assert editors.parse("") == []
    assert editors.parse("notebook,spreadsheet") == ["notebook"]


def test_offers_follows_the_environment(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.delenv("EDITORS", raising=False)
    assert editors.offers("board") and editors.offers("molecule")
    monkeypatch.setenv("EDITORS", "notebook")
    assert editors.offers("notebook") and not editors.offers("board")


@pytest.mark.parametrize("setting, expected", [(None, None), ("notebook,json", ["notebook", "json"]), ("", [])])
async def test_every_open_tells_the_page(
    setting: str | None, expected: list[str] | None,
    test_session: TestSession, test_client: TestClient, monkeypatch: pytest.MonkeyPatch,
):
    if setting is None:
        monkeypatch.delenv("EDITORS", raising=False)
    else:
        monkeypatch.setenv("EDITORS", setting)
    await tables(test_session)
    course, event, _ = await a_course(test_session)
    _, students = await someone(test_session, (course, "student"))
    activity = encode_uuid(event.id)

    opened = await test_client.get("/workspace/default", headers=students, params={"slug_or_activity_id": activity})
    assert opened.status_code == status.HTTP_200_OK, opened.text
    assert opened.json()["editors"] == expected

    files = await test_client.get("/workspace/files", headers=students, params={"kind": "activity", "activity": activity})
    assert files.status_code == status.HTTP_200_OK, files.text
    assert files.json()["editors"] == expected


async def test_desmos_only_where_boards_are(test_client: TestClient, monkeypatch: pytest.MonkeyPatch):
    from routes import desmos

    monkeypatch.setattr(desmos, "desmos_api_key", "a-key")
    monkeypatch.setenv("EDITORS", "notebook")
    assert (await test_client.get("/desmos/available")).json() == {"available": False}
    monkeypatch.setenv("EDITORS", "notebook,board")
    assert (await test_client.get("/desmos/available")).json() == {"available": True}


def test_the_tutor_is_told_only_the_formats_on_screen():
    notebook = document.kit(True, {"notebook"}).system
    assert "notebook (Jupyter)" in notebook
    for elsewhere in ("flashcard deck", "step sequencer", "DC breadboard", "molecular model kit", "interactive reading"):
        assert elsewhere not in notebook
    assert "edit_document" in notebook
    assert document.kit(False).system == document.SYSTEM
    assert "- json: any JSON" in document.system({"a-format-from-a-newer-page"})
