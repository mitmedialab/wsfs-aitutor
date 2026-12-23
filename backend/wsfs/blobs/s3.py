"""A blob store in an S3 bucket: the object store `FilesystemBlobs` stood in
for. Any S3-compatible service works; `endpoint_url` points it elsewhere."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncIterator
from typing import Any, final

from .pieces import Upload, read_pieces
from .protocol import is_named, names_bytes

MISSING = {"404", "NoSuchKey", "NotFound"}


@final
class S3Blobs:
    """`Blobs` as objects in an S3 bucket, each keyed by its digest under
    `prefix`.

    `client` is a boto3 S3 client; `connect` makes one. Errors other than a
    missing object are raised as boto3 raises them.
    """

    def __init__(self, client: Any, bucket: str, prefix: str = "") -> None:
        self.client = client
        self.bucket = bucket
        self.prefix = prefix.strip("/")

    @classmethod
    def connect(
        cls,
        bucket: str,
        *,
        prefix: str = "",
        region: str | None = None,
        endpoint_url: str | None = None,
        access_key_id: str | None = None,
        secret_access_key: str | None = None,
    ) -> S3Blobs:
        """A store over a new boto3 client. Credentials left out are found as
        boto3 finds them. Connects to nothing until used; `check` does."""
        import boto3
        from botocore.config import Config

        client = boto3.client(
            "s3",
            region_name=region,
            endpoint_url=endpoint_url,
            aws_access_key_id=access_key_id,
            aws_secret_access_key=secret_access_key,
            config=Config(retries={"max_attempts": 3, "mode": "standard"}),
        )
        return cls(client, bucket, prefix)

    def key(self, digest: str) -> str:
        """The object key for a digest. Raises `ValueError` for anything that
        is not a sha256."""
        if not names_bytes(digest):
            raise ValueError(f"not a sha256: {digest!r}")
        return f"{self.prefix}/{digest}" if self.prefix else digest

    def check(self) -> None:
        """Raises if the bucket cannot be reached with these credentials."""
        self.client.head_bucket(Bucket=self.bucket)

    async def holds(self, digest: str) -> bool:
        return names_bytes(digest) and await asyncio.to_thread(self._exists, digest)

    async def read(self, digest: str) -> bytes:
        return await asyncio.to_thread(lambda: self._get(digest)["Body"].read())

    async def stream(self, digest: str) -> tuple[int, AsyncIterator[bytes]]:
        response = await asyncio.to_thread(self._get, digest)
        return response["ContentLength"], read_pieces(response["Body"])

    async def store(self, digest: str, data: bytes | Upload) -> bool:
        if not await is_named(digest, data):
            return False
        await asyncio.to_thread(self._put, digest, data)
        return True

    def _exists(self, digest: str) -> bool:
        from botocore.exceptions import ClientError

        try:
            self.client.head_object(Bucket=self.bucket, Key=self.key(digest))
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in MISSING:
                return False
            raise
        return True

    def _get(self, digest: str) -> Any:
        from botocore.exceptions import ClientError

        try:
            return self.client.get_object(Bucket=self.bucket, Key=self.key(digest))
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in MISSING:
                raise FileNotFoundError(digest) from error
            raise

    def _put(self, digest: str, data: bytes | Upload) -> None:
        # The service re-checks the hash on the way in, so a corrupted upload is refused.
        checksum = base64.b64encode(bytes.fromhex(digest)).decode()
        if isinstance(data, Upload):
            _ = data.file.seek(0)
        self.client.put_object(
            Bucket=self.bucket,
            Key=self.key(digest),
            Body=data.file if isinstance(data, Upload) else data,
            ChecksumSHA256=checksum,
        )
