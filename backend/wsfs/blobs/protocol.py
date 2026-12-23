"""What this package needs of a blob store, and nothing more.

Bytes are named by their sha256, which is what makes `Store` idempotent:
re-uploading the same bytes is a no-op, a mismatched hash is refused before
anything is written, and a cached blob can never be stale -- only pointers to
it can. Any store that can honor those three answers will do.
"""

from __future__ import annotations

import asyncio
import hashlib
import re
from collections.abc import AsyncIterator
from typing import Protocol, runtime_checkable

from .pieces import Upload

SHA256 = re.compile(r"^[0-9a-f]{64}$")


def digest_of(data: bytes) -> str:
    """The name these bytes are stored under: their sha256, in lowercase hex."""
    return hashlib.sha256(data).hexdigest()


async def is_named(digest: str, data: bytes | Upload) -> bool:
    """Whether these are the bytes `digest` names. Hashed in a thread, or as
    they arrived."""
    if not names_bytes(digest):
        return False
    return digest == (data.digest if isinstance(data, Upload) else await asyncio.to_thread(digest_of, data))


def names_bytes(digest: str) -> bool:
    """Whether this could be a sha256 at all -- checked before it reaches a
    store, so no implementation has to defend its own namespace."""
    return SHA256.match(digest) is not None


@runtime_checkable
class Blobs(Protocol):
    """Async because a real store is a network away, even when the first one
    written is not."""

    async def holds(self, digest: str) -> bool:
        """Whether bytes with this digest are stored."""
        ...

    async def read(self, digest: str) -> bytes:
        """The bytes with this digest. Raises `FileNotFoundError` when none are stored."""
        ...

    async def stream(self, digest: str) -> tuple[int, AsyncIterator[bytes]]:
        """`read`, a piece at a time: how many bytes there are, and the pieces."""
        ...

    async def store(self, digest: str, data: bytes | Upload) -> bool:
        """False when the bytes are not what the name claims -- nothing written."""
        ...
