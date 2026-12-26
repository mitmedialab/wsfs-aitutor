"""An update is read before pycrdt is given it: what typing and deleting makes
is taken, and nothing else."""

from __future__ import annotations

import random
from base64 import b64decode
from uuid import UUID

import pytest
from pycrdt import Array, Doc, Map, Text, merge_updates

from wsfs.documents import CONTENT, Document, open_document
from wsfs.updates import NotAnUpdate, read_state, read_update


def test_all_that_people_type_and_delete_is_read_as_far_as_it_goes() -> None:
    chance = random.Random(7)
    for _ in range(40):
        docs = [Doc({CONTENT: Text()}, client_id=client) for client in (1, 200, 2**32 - 1)]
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
        whole = Document(UUID(int=1))
        whole.take_in(merge_updates(*(doc.get_update() for doc in docs)))
        assert read_update(whole.encode()).ends == read_state(whole.state)
        # Joined into fewer, they say the same, in any order.
        chance.shuffle(changes)
        merged = merge_updates(*changes)
        plain, joined = open_document(merged), open_document(read_update(merged).data)
        assert joined.get_update() == plain.get_update() == whole.encode()


def test_letters_sent_one_by_one_are_given_to_the_library_as_one_string() -> None:
    """Thirty thousand of them took half a gigabyte, and a hundred thousand the process."""
    doc, changes = open_document(), list[bytes]()
    doc[CONTENT] += "ab"
    seed = doc.get_update()
    _ = doc.observe(lambda event: changes.append(event.update))
    for _ in range(3000):
        doc[CONTENT].insert(1, "é")
    for at in range(3001, 6001):
        doc[CONTENT].insert(at, "x")
    typed = merge_updates(*changes)
    read = read_update(typed)
    assert len(typed) > 40_000 and len(read.data) < len(typed) - 20_000
    assert read_update(read.data) == read
    assert str(open_document(seed, read.data)[CONTENT]) == str(doc[CONTENT])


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
        _ = read_update(_made(put))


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
        _ = read_update(update)
