"""An update is read before pycrdt is given it: what typing and deleting makes
is taken, and nothing else."""

from __future__ import annotations

import random
from base64 import b64decode

import pytest
from pycrdt import Array, Doc, Map, Text, merge_updates

from wsfs.documents import CONTENT, Document, open_document
from wsfs.updates import NotAnUpdate, read_ends, read_state


def test_all_that_people_type_and_delete_is_read_as_far_as_it_goes() -> None:
    chance = random.Random(7)
    for _ in range(40):
        docs = [open_document(client=client) for client in (1, 200, 2**32 - 1)]
        changes: list[bytes] = []
        for doc in docs:
            _ = doc.observe(lambda event: changes.append(event.update))
        for _ in range(60):
            doc = chance.choice(docs)
            text = doc[CONTENT]
            letters = str(text)
            at = len(letters[: chance.randrange(len(letters) + 1)].encode())
            if letters and chance.random() < 0.3:
                start = chance.randrange(len(letters))
                end = min(len(letters), start + chance.randrange(1, 4))
                del text[len(letters[:start].encode()) : len(letters[:end].encode())]
            else:
                text.insert(at, chance.choice(["a", "é", "😀", "two\nlines", "👨‍👩‍👧"]))
            if chance.random() < 0.2:
                doc.apply_update(chance.choice(docs).get_update())
        for change in changes:
            _ = read_ends(change)
        whole = Document()
        whole.take_in(merge_updates(*(doc.get_update() for doc in docs)))
        assert read_ends(whole.encode()) == read_state(whole.state)


def _made(put: str) -> bytes:
    """An update of somebody who does more than type."""
    doc: Doc = Doc(client_id=5)  # pyright: ignore[reportMissingTypeArgument]
    doc[CONTENT] = text = Text("ab")
    if put == "a picture in the text":
        text.insert_embed(1, {"image": "x"})
    elif put == "a mark on the text":
        text.format(0, 1, {"bold": True})
    elif put == "another text":
        doc["other"] = Text("c")
    elif put == "a list":
        doc["other"] = Array([1])
    elif put == "a list where the text is":
        doc = Doc(client_id=5)
        doc[CONTENT] = Array([1])
    elif put == "a property":
        doc = Doc(client_id=5)
        doc[CONTENT] = Map({"a": "b"})
    return doc.get_update()


@pytest.mark.parametrize(
    "put",
    ["a picture in the text", "a mark on the text", "another text", "a list", "a list where the text is", "a property"],
)
def test_what_does_more_than_type_and_delete_is_refused(put: str) -> None:
    with pytest.raises(NotAnUpdate):
        _ = read_ends(_made(put))


@pytest.mark.parametrize(
    "update",
    [
        pytest.param(b64decode("AQFNAAQBB2NvbnRlbnQCYYAA"), id="half a letter, which ended the process"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x01\xff\x00", id="a byte that is no letter"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x03\xed\xa0\x80\x00", id="half an emoji"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x7fab\x00", id="a string longer than all there is"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x00\x00", id="a string of nothing"),
        pytest.param(b"\x01\x01\x80\x80\x80\x80\x10\x00\x04\x01\x07content\x01a\x00", id="a client id of 33 bits"),
        pytest.param(b"\xff" * 30, id="a number without an end"),
        pytest.param(b"\x00\x00\x00", id="more after the end"),
        pytest.param(b"", id="nothing at all"),
        pytest.param(b"nonsense", id="nonsense"),
    ],
)
def test_what_is_no_update_is_refused(update: bytes) -> None:
    with pytest.raises(NotAnUpdate):
        _ = read_ends(update)
