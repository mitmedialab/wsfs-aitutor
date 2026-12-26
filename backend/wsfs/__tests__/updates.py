"""An update is read before pycrdt is given it: what typing and deleting makes
is taken, and whatever else is a document's is taken as deleted."""

from __future__ import annotations

import random
from base64 import b64decode
from uuid import UUID

import pytest
from pycrdt import Doc, Text, merge_updates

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


@pytest.mark.parametrize(
    ("update", "text"),
    [
        # Made by Yjs (13.6) in a document that says "ab", in which somebody typed Z, X and Y after it.
        pytest.param("AgMMAMQLAAsCAViECwEBWUQLAAFaAwsABAEHY29udGVudAFhhAsAAWLFCwALAQ17ImltYWdlIjoieCJ9AA==", "ZaXbY", id="a picture in the text"),
        pytest.param("AgMOAMQNAw0BAViEDQEBWUQNAgFaBA0ABAEHY29udGVudAFhhA0AAWJGDQAEYm9sZAR0cnVlxg0ADQEEYm9sZARudWxsAA==", "ZaXbY", id="a mark on the text"),
        pytest.param("AgMQAMQPAA8CAViEDwEBWUQPAAFaBg8ABAEHY29udGVudAFhhA8AAWLHDwAPAQAIAA8CBX0BfEAgAAB3AXh1An0DdQF9BHYBAWF+hw8HAgQADwgEZGVlcAA=", "ZaXbY", id="a list in the text"),
        pytest.param("AgMSAMQRABEBAViEEQEBWUQRAAFaAxEABAEHY29udGVudAFhhBEAAWIoAQdjb250ZW50AWsBdwF2AA==", "ZaXbY", id="a property of the text"),
        pytest.param("AgMUAMQTABMBAViEEwEBWUQTAAFaBBMABAEHY29udGVudAFhhBMAAWIhAQF4AWsBqBMCAXYBBGRlZXB1A3h/egAAAAAAAAAKARMBAgE=", "ZaXbY", id="a map"),
        pytest.param("AgMWAMQVABUBAViEFQEBWUQVAAFaBBUABAEHY29udGVudAFhhBUAAWIDAQF4AgECiBUCAntUskmtJZTDfX3GAQA=", "ZaXbY", id="bytes in a list"),
        pytest.param("AgMYAMQXABcBAViEFwEBWUQXAAFaAxcABAEHY29udGVudAFhhBcAAWIEAQF4AmNkAA==", "ZaXbY", id="another text"),
        pytest.param("AgMaAMQZABkBAViEGQEBWUQZAAFaBxkABAEHY29udGVudAFhhBkAAWIHAQF4AwFwKAAZAgFhAXcBYgcAGQIGBAAZBAF0hxkCBQFoAA==", "ZaXbY", id="a page"),
        pytest.param("AgMcAMQbABsBAViEGwEBWUQbAAFaAxsABAEHY29udGVudAFhhBsAAWIpAQF4AWsBZ3YBBG1ldGF2AQFhfQEA", "ZaXbY", id="a document"),
        pytest.param("AgFjAIIdAAIDInEiATECHQAEAQdjb250ZW50AmFihGMBAVkA", "abY", id="values of an older kind"),
        pytest.param("AgFfACgBB2NvbnRlbnQBYQF3AWIBHgAEAQdjb250ZW50AmFiAA==", "ab", id="a map where the text is"),
    ],
)
def test_what_is_no_typing_is_taken_as_deleted_and_the_text_beside_it_kept(update: str, text: str) -> None:
    whole = Document(UUID(int=1))
    whole.take_in(b64decode(update))
    assert whole.text == text
    # There is nothing left in it that its string doesn't show, for an edit to be misplaced by.
    assert len(whole._doc[CONTENT]) == len(text)


def test_whoever_has_what_is_no_typing_is_told_that_it_is_deleted() -> None:
    theirs = Doc({CONTENT: Text("ab")}, client_id=5)
    text = theirs[CONTENT]
    text.insert_embed(1, {"image": "x"})
    text.format(0, 1, {"bold": True})
    whole = Document(UUID(int=1))
    whole.take_in(theirs.get_update())
    change = whole.collect()
    assert len(text) == 3 and change is not None
    theirs.apply_update(change)
    assert len(text) == 2 and str(text) == whole.text == "ab"
    assert theirs.get_update() == whole.encode()


def test_values_nested_deep_are_read_without_going_deep() -> None:
    """A library that reads each inside the one around it ends the process."""
    deep = b"\x75\x01" * 100_000 + b"\x7e"
    update = b"\x01\x01\x05\x00\x08\x01\x01x\x01" + deep + b"\x00"
    assert len(read_update(update).data) < 30


@pytest.mark.parametrize(
    "update",
    [
        pytest.param(b64decode("AQFNAAQBB2NvbnRlbnQCYYAA"), id="half a letter, which ended the process"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x01\xff\x00", id="a byte that is no letter"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x03\xed\xa0\x80\x00", id="half an emoji"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x7fab\x00", id="a string longer than all there is"),
        pytest.param(b"\x01\x01\x05\x00\x04\x01\x07content\x00\x00", id="a string of nothing"),
        pytest.param(b"\x01\x01\x80\x80\x80\x80\x10\x00\x04\x01\x07content\x01a\x00", id="a client id of 33 bits"),
        pytest.param(b"\x01\x01\x05\x00\x0b\x01\x07content\x01a\x00", id="a struct of no kind"),
        pytest.param(b"\x01\x01\x05\x00\x07\x01\x01x\x07\x00", id="a shared type of no kind"),
        pytest.param(b"\x01\x01\x05\x00\x08\x01\x01x\x01\x05\x00", id="a value of no kind"),
        pytest.param(b"\xff" * 30, id="a number without an end"),
        pytest.param(b"\x00\x00\x00", id="more after the end"),
        pytest.param(b"", id="nothing at all"),
        pytest.param(b"nonsense", id="nonsense"),
    ],
)
def test_what_is_no_update_is_refused(update: bytes) -> None:
    with pytest.raises(NotAnUpdate):
        _ = read_update(update)
