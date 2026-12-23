"""Text Postgres cannot hold, sent by a client: it is kept all the same.

A `text` or `jsonb` column refuses U+0000, and half of a surrogate pair. A C
program prints the first by printing a string's terminator, and JavaScript
makes the second by cutting an emoji in two. One such character must not fail
the request: a client keeps what was not answered and presents it again with
every Initialize, so it would be refused everything from then on, and show no
files at all.
"""

import json
from hashlib import sha256
from typing import Any

import pytest

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from wsfs.__tests__.records import _student_in
from wsfs.contract import Refusal
from wsfs.minted import mint

JSON = ("Content-Type", "application/json")
"""Sent as a browser writes it, escaped (`\\ud83d`): the test client would refuse to write half a pair."""

UNSTORABLE = pytest.mark.parametrize("character", ["\x00", "\ud83d"], ids=["NUL", "half a pair"])


@UNSTORABLE
async def test_text_and_output_nothing_can_hold_are_kept_without_it(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    character: str,
):
    client = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, created = await client.create("a.txt", f"before{character}after")
    assert await client.text_of(entry, created) == "before\ufffdafter"
    written, answer = await client.write(entry, created, f"again{character}")
    assert answer["rejected"] is False
    assert await client.text_of(entry, written) == "again\ufffd"

    snapshot, answer = await client.snapshot(entry, created, written)
    assert answer["rejected"] is False
    outputs = [{"output_type": "stream", "text": [f"Hello{character}\n"], f"key{character}": 1}]
    _, answer = await client.submit(op="execute", id=str(entry), snapshot=str(snapshot), outputs=outputs)
    assert answer["rejected"] is False


@UNSTORABLE
async def test_a_queue_holding_some_still_opens_the_workspace(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    character: str,
):
    client = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, version = mint(), mint()
    create = {
        "op": "create",
        "transaction": str(version),
        "id": str(entry),
        "type": "file",
        "name": "a.txt",
        "content": {"type": "text", "content": f"x{character}"},
    }
    response = await client.client.post(f"{client.at}/initialize", content=json.dumps({"outbox": [create]}), headers=[client.header, JSON])
    assert response.status_code == 200, response.text
    assert response.json()["applied_transactions"] == [str(version)]
    assert [one["id"] for one in response.json()["entries"]] == [str(entry)]


HASH = sha256(b"abc").hexdigest()


def _bytes(**said: Any) -> dict[str, Any]:
    return {"content": {"type": "binary", "hash": HASH, "size": 3, "mime": "text/plain", **said}}


# What each field was sent as, and what became of the item: None, it landed;
# otherwise the reason it was refused.
OUT_OF_BOUNDS: dict[str, tuple[dict[str, Any], str | None]] = {
    "half an emoji in a name": ({"name": "a\ud83d.txt"}, None),
    "a NUL in a name": ({"name": "a\x00.txt"}, Refusal.NAME_INVALID),
    "a name of 5,000 characters": ({"name": "n" * 5_000}, Refusal.NAME_INVALID),
    "an offset no clock has": ({"offset": 5_000}, None),
    "an offset past any integer": ({"offset": 10**30}, None),
    "a NUL in a MIME type": (_bytes(mime="te\x00xt"), None),
    "a MIME type of 100,000 characters": (_bytes(mime="m" * 100_000), None),
    "a size below nothing": (_bytes(size=-3), None),
    "a size past the column": (_bytes(size=2**40), None),
    "a NUL for a hash": (_bytes(hash="\x00"), Refusal.BYTES_NEVER_STORED),
    "a hash of 100,000 characters": (_bytes(hash="f" * 100_000), Refusal.BYTES_NEVER_STORED),
    "half an emoji in a hash": (_bytes(hash="\ud83d" * 64), Refusal.BYTES_NEVER_STORED),
}


@pytest.mark.parametrize("sent, refusal", OUT_OF_BOUNDS.values(), ids=OUT_OF_BOUNDS)
async def test_one_field_out_of_bounds_is_answered_for_itself_and_the_queue_lands(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    sent: dict[str, Any],
    refusal: str | None,
):
    """What a client queued offline is presented whole, at every Initialize. One
    item that fails the request fails it every time, and nothing queued behind
    it is ever stored."""
    client = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    stored = await client.client.put(f"{client.at}/blobs/{HASH}", content=b"abc", headers=[client.header])
    assert stored.json() == {"rejected": False}

    def create(name: str) -> dict[str, Any]:
        content = {"type": "text", "content": name}
        ids = {"transaction": str(mint()), "id": str(mint())}
        return {"op": "create", "type": "file", "name": name, "content": content, **ids}

    odd, behind = {**create("odd.txt"), **sent}, create("behind.txt")
    response = await client.client.post(
        f"{client.at}/initialize", content=json.dumps({"outbox": [odd, behind]}), headers=[client.header, JSON]
    )
    assert response.status_code == 200, response.text
    applied, rejected = response.json()["applied_transactions"], response.json()["rejected_transactions"]
    assert behind["transaction"] in applied
    assert [one["reason"] for one in rejected] == ([] if refusal is None else [refusal])
    assert (odd["transaction"] in applied) is (refusal is None)


@pytest.mark.parametrize(
    "output",
    [float("nan"), float("inf"), 10**400, "[" * 400 + "]" * 400, "[" * 5000 + "]" * 5000],
    ids=["NaN", "Infinity", "10**400", "deep", "deeper"],
)
async def test_an_output_no_column_holds_is_kept_as_near_as_it_can_be(
    test_session: TestSession,
    test_client: TestClient,
    test_student: TestStudent,
    test_student_header: TestStudentHeader,
    test_workspace: TestWorkspace,
    output: Any,
):
    """JSON has no NaN, and Python writes one all the same: a notebook saved by
    another program holds them."""
    client = await _student_in(test_session, test_client, test_student, test_student_header, test_workspace.id)
    entry, version = await client.create("a.txt", "x")
    snapshot, _ = await client.snapshot(entry, version, version)
    sent = f'{{"value": {output if isinstance(output, str) else json.dumps(output)}}}'
    run = {"op": "execute", "transaction": str(mint()), "id": str(entry), "snapshot": str(snapshot)}
    body = json.dumps(run)[:-1] + f', "outputs": [{sent}, "kept"]}}'
    response = await client.client.post(f"{client.at}/transactions", content=body, headers=[client.header, JSON])
    assert response.status_code == 200, response.text
    assert response.json()["rejected"] is False
