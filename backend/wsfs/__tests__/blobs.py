"""The blob stores keep the `Blobs` promises: bytes named by their sha256,
a store that refuses a name that does not match, and a missing blob read as
`FileNotFoundError`, on disk and in S3 (against a fake boto3 client).
"""

import hashlib
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

from wsfs.blobs import FilesystemBlobs, S3Blobs, digest_of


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

        class Body:
            def read(self) -> bytes:
                return data

        return {"Body": Body()}

    def put_object(self, Bucket: str, Key: str, Body: bytes, ChecksumSHA256: str) -> None:
        self.objects[(Bucket, Key)] = Body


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
