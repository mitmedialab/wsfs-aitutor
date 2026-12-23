"""Text Postgres cannot hold, sent by a client: it is kept all the same.

A `text` or `jsonb` column refuses U+0000, and half of a surrogate pair. A C
program prints the first by printing a string's terminator, and JavaScript
makes the second by cutting an emoji in two. One such character must not fail
the request: a client keeps what was not answered and presents it again with
every Initialize, so it would be refused everything from then on, and show no
files at all.
"""

import json

import pytest

from conftest import TestClient, TestSession, TestStudent, TestStudentHeader, TestWorkspace
from wsfs.__tests__.records import _student_in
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
