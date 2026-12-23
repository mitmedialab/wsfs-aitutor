"""Bytes on their way in or out, a piece at a time.

A file may be 64 MB, and a class hands in its photos together. Held whole,
each cost its size in memory twice over, and hashing one kept everybody else
waiting for a tenth of a second.
"""

from __future__ import annotations

import asyncio
import hashlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from tempfile import SpooledTemporaryFile
from typing import Protocol, final

PIECE = 2**20
"""Bytes in memory at once for each file on its way."""


class Readable(Protocol):
    def read(self, size: int, /) -> bytes: ...
    def close(self) -> None: ...


async def read_pieces(file: Readable) -> AsyncIterator[bytes]:
    """What is left of `file`, read in a thread. Closes it."""
    try:
        while piece := await asyncio.to_thread(file.read, PIECE):
            yield piece
    finally:
        file.close()


@final
class Upload:
    """A request's body: on disk once it is over `PIECE`, and its sha256."""

    def __init__(self) -> None:
        self.file = SpooledTemporaryFile(max_size=PIECE)
        self._sha256 = hashlib.sha256()

    def add(self, piece: bytes) -> None:
        self._sha256.update(piece)
        _ = self.file.write(piece)

    @property
    def digest(self) -> str:
        return self._sha256.hexdigest()


@asynccontextmanager
async def receive(body: AsyncIterator[bytes]) -> AsyncIterator[Upload]:
    """All of `body`, for as long as the block lasts."""
    upload = Upload()
    try:
        arrived: list[bytes] = []
        size = 0
        async for chunk in body:
            arrived.append(chunk)
            size += len(chunk)
            if size >= PIECE:
                await asyncio.to_thread(upload.add, b"".join(arrived))
                arrived, size = [], 0
        await asyncio.to_thread(upload.add, b"".join(arrived))
        yield upload
    finally:
        upload.file.close()
