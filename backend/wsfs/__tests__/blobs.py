"""The blob stores keep the `Blobs` promises: bytes named by their sha256,
a store that refuses a name that does not match, and a missing blob read as
`FileNotFoundError`, on disk and in S3 (against a fake boto3 client). Files
go in and out a piece at a time.
"""

import base64
import hashlib
import os
import random
import tracemalloc
from collections.abc import AsyncIterator
from io import BytesIO
from pathlib import Path
from typing import Any

import pytest
from botocore.exceptions import ClientError

from wsfs.blobs import Blobs, FilesystemBlobs, S3Blobs, digest_of, receive
from wsfs.blobs.pieces import PIECE


class FakeS3:
    """Just enough of boto3's S3 client for the store to talk to."""

    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}

    def _missing(self, code: str) -> ClientError:
        return ClientError({"Error": {"Code": code, "Message": "nope"}}, "HeadObject")

    def head_bucket(self, Bucket: str) -> None:
        pass

    def head_object(self, Bucket: str, Key: str) -> dict:
        if (Bucket, Key) not in self.objects:
            raise self._missing("404")
        return {}

    def get_object(self, Bucket: str, Key: str) -> dict:
        if (Bucket, Key) not in self.objects:
            raise self._missing("NoSuchKey")
        data = self.objects[(Bucket, Key)]

        return {"Body": BytesIO(data), "ContentLength": len(data)}

    def put_object(self, Bucket: str, Key: str, Body: Any, ChecksumSHA256: str) -> None:
        data = Body if isinstance(Body, bytes) else Body.read()
        assert base64.b64decode(ChecksumSHA256) == hashlib.sha256(data).digest()
        self.objects[(Bucket, Key)] = data


DATA = b"a picture, allegedly"
DIGEST = hashlib.sha256(DATA).hexdigest()


async def test_s3_round_trip() -> None:
    client = FakeS3()
    store = S3Blobs(client, "bucket", prefix="/blobs/")
    assert not await store.holds(DIGEST)
    assert await store.store(DIGEST, DATA)
    assert ("bucket", f"blobs/{DIGEST}") in client.objects
    assert await store.holds(DIGEST)
    assert await store.read(DIGEST) == DATA


async def test_s3_refuses_a_lying_name() -> None:
    client = FakeS3()
    store = S3Blobs(client, "bucket")
    assert not await store.store(DIGEST, b"other bytes")
    assert not await store.store("not-a-hash", DATA)
    assert client.objects == {}
    assert not await store.holds("not-a-hash")


async def test_s3_missing_reads_like_the_filesystem() -> None:
    store = S3Blobs(FakeS3(), "bucket")
    with pytest.raises(FileNotFoundError):
        await store.read(DIGEST)


async def test_s3_other_errors_surface() -> None:
    client = FakeS3()

    def broken(Bucket: str, Key: str) -> dict:
        raise ClientError({"Error": {"Code": "AccessDenied", "Message": ""}}, "HeadObject")

    client.head_object = broken  # type: ignore[method-assign]
    with pytest.raises(ClientError):
        await S3Blobs(client, "bucket").holds(DIGEST)


async def test_filesystem_round_trip(tmp_path: Path) -> None:
    store = FilesystemBlobs(tmp_path / "blobs")
    assert not await store.holds(DIGEST)
    assert await store.store(DIGEST, DATA)
    assert await store.holds(DIGEST)
    assert await store.read(DIGEST) == DATA
    assert digest_of(DATA) == DIGEST


async def test_filesystem_stores_of_one_blob_at_once_leave_it_whole_and_nothing_staged(tmp_path: Path) -> None:
    import asyncio

    data = bytes(range(256)) * 4096
    digest = digest_of(data)
    store = FilesystemBlobs(tmp_path / "blobs")

    async def keep_reading() -> set[int]:
        sizes: set[int] = set()
        for _ in range(200):
            if await store.holds(digest):
                sizes.add(len(await store.read(digest)))
            await asyncio.sleep(0)
        return sizes

    stored, sizes = await asyncio.gather(
        asyncio.gather(*(store.store(digest, data) for _ in range(8))), keep_reading()
    )
    assert all(stored)
    assert sizes <= {len(data)}
    assert await store.read(digest) == data
    assert [path.name for path in (tmp_path / "blobs").iterdir()] == [digest]


# -- a piece at a time -------------------------------------------------------------------

STORES = ["filesystem", "s3"]


def _store(kind: str, tmp_path: Path) -> Blobs:
    return FilesystemBlobs(tmp_path / "blobs") if kind == "filesystem" else S3Blobs(FakeS3(), "bucket")


async def _arriving(chunk: bytes, times: int) -> AsyncIterator[bytes]:
    """A body as the server hands it on: in chunks of 64 KB or so."""
    for _ in range(times):
        yield chunk


@pytest.mark.parametrize("kind", STORES)
@pytest.mark.parametrize("size", [0, 5, PIECE - 1, PIECE, 3 * PIECE + 7])
async def test_a_file_comes_back_as_it_was_sent(kind: str, size: int, tmp_path: Path) -> None:
    store = _store(kind, tmp_path)
    data = random.Random(size).randbytes(size)
    chunks = [data[at : at + 65_536] for at in range(0, size, 65_536)]

    async def body() -> AsyncIterator[bytes]:
        for chunk in chunks:
            yield chunk

    async with receive(body()) as upload:
        assert upload.digest == digest_of(data)
        assert not await store.store(DIGEST, upload), "under a name that is not its own"
        assert not await store.holds(DIGEST)
        assert await store.store(upload.digest, upload)

    length, pieces = await store.stream(digest_of(data))
    assert length == size
    assert b"".join([piece async for piece in pieces]) == data
    assert await store.read(digest_of(data)) == data


@pytest.mark.parametrize("kind", STORES)
async def test_a_file_that_is_not_there_is_known_before_any_of_it_is_sent(kind: str, tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        await _store(kind, tmp_path).stream(DIGEST)


async def test_a_large_file_is_never_all_in_memory(tmp_path: Path) -> None:
    """32 MB there and back. Held whole, it was in memory twice over on its
    way in, and once more on its way out."""
    store = _store("filesystem", tmp_path)
    chunk = bytes(range(256)) * 256
    tracemalloc.start()
    try:
        async with receive(_arriving(chunk, 512)) as upload:
            digest = upload.digest
            assert await store.store(digest, upload)
        size, pieces = await store.stream(digest)
        assert size == sum([len(piece) async for piece in pieces]) == 32 * PIECE
        _, most = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert most < 8 * PIECE


@pytest.mark.parametrize(
    "left", [b"", DATA[:7], DATA[:-1] + b"?", DATA + b"?"], ids=["empty", "cut short", "changed", "longer"]
)
async def test_a_damaged_file_counts_as_missing_and_can_be_stored_again(left: bytes, tmp_path: Path) -> None:
    """What a power cut leaves. `holds` said yes to an empty file, so its bytes
    were never asked for again."""
    root = tmp_path / "blobs"
    assert await FilesystemBlobs(root).store(DIGEST, DATA)
    _ = (root / DIGEST).write_bytes(left)

    store = FilesystemBlobs(root)
    with pytest.raises(FileNotFoundError):
        await store.read(DIGEST)
    assert not await store.holds(DIGEST)
    assert await store.store(DIGEST, DATA)
    assert await store.holds(DIGEST)
    assert await store.read(DIGEST) == DATA


async def test_a_file_is_on_the_disk_before_its_name_is_and_its_name_before_it_is_answered_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = FilesystemBlobs(tmp_path / "blobs")
    done: list[str] = []
    fsync, replace = os.fsync, os.replace

    def syncing(descriptor: int) -> None:
        opened = Path(os.readlink(f"/proc/self/fd/{descriptor}"))
        done.append("the folder" if opened.is_dir() else f"{opened.stat().st_size} bytes")
        fsync(descriptor)

    def replacing(source: Path, target: Path) -> None:
        done.append("the name")
        replace(source, target)

    monkeypatch.setattr(os, "fsync", syncing)
    monkeypatch.setattr(os, "replace", replacing)
    assert await store.store(DIGEST, DATA)
    assert done == [f"{len(DATA)} bytes", "the name", "the folder"]


async def test_a_file_is_checked_once_and_not_each_time_it_is_asked_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "blobs"
    assert await FilesystemBlobs(root).store(DIGEST, DATA)
    read: list[object] = []
    file_digest = hashlib.file_digest
    monkeypatch.setattr(hashlib, "file_digest", lambda file, name: read.append(file) or file_digest(file, name))

    store = FilesystemBlobs(root)
    for _ in range(3):
        assert await store.holds(DIGEST)
    assert len(read) == 1
    _ = (root / DIGEST).write_bytes(b"")
    assert not await store.holds(DIGEST)
