"""A blob store on a local disk. Enough for one machine, and a worked example
of the protocol for the object store that replaces it."""

from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
from collections.abc import AsyncIterator
from pathlib import Path
from typing import final
from uuid import uuid4

from .pieces import PIECE, Upload, read_pieces
from .protocol import digest_of, is_named, names_bytes


@final
class FilesystemBlobs:
    """`Blobs` as files in one directory, each named by its digest.

    Made if missing. A store writes a staged file and renames it into place,
    so a reader never sees half a blob. Each store stages under a name of its
    own: two stores of one blob at once, sharing one staged file, would have
    the second still writing into the file the first had already renamed
    into place, where a reader could find it half written.

    A blob answered for is on the disk, its name too: a row in the database
    may name it from then on, and the database survives a power cut. A file
    that is not the bytes its name says counts as missing, so whoever has them
    is asked for them again.
    """

    def __init__(self, root: Path) -> None:
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self._whole: dict[str, tuple[int, int]] = {}
        """The files this process has checked: size and time of last change."""

    async def holds(self, digest: str) -> bool:
        return names_bytes(digest) and await asyncio.to_thread(self._is_whole, digest)

    async def read(self, digest: str) -> bytes:
        data = await asyncio.to_thread(self._path(digest).read_bytes)
        if await asyncio.to_thread(digest_of, data) != digest:
            raise FileNotFoundError(f"{digest} is damaged")
        return data

    async def stream(self, digest: str) -> tuple[int, AsyncIterator[bytes]]:
        if not await asyncio.to_thread(self._is_whole, digest):
            raise FileNotFoundError(f"{digest} is missing or damaged")
        file = await asyncio.to_thread(self._path(digest).open, "rb")
        return os.fstat(file.fileno()).st_size, read_pieces(file)

    async def store(self, digest: str, data: bytes | Upload) -> bool:
        if not await is_named(digest, data):
            return False
        await asyncio.to_thread(self._write_atomically, self._path(digest), data)
        return True

    def _path(self, digest: str) -> Path:
        if not names_bytes(digest):
            raise ValueError(f"not a sha256: {digest!r}")
        return self.root / digest

    def _is_whole(self, digest: str) -> bool:
        """Whether the file is there and is what its name says. Read whole the
        first time, and again only once it has changed."""
        try:
            with self._path(digest).open("rb") as file:
                about = os.fstat(file.fileno())
                seen = (about.st_size, about.st_mtime_ns)
                if self._whole.get(digest) != seen:
                    if hashlib.file_digest(file, "sha256").hexdigest() != digest:
                        return False
                    self._whole[digest] = seen
        except FileNotFoundError:
            return False
        return True

    @staticmethod
    def _write_atomically(path: Path, data: bytes | Upload) -> None:
        staging_path = path.with_name(f"{path.name}.{uuid4().hex}.staged")
        try:
            with staging_path.open("wb") as staged:
                if isinstance(data, Upload):
                    _ = data.file.seek(0)
                    shutil.copyfileobj(data.file, staged, PIECE)
                else:
                    _ = staged.write(data)
                staged.flush()
                os.fsync(staged.fileno())
            os.replace(staging_path, path)
            folder = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)
        finally:
            staging_path.unlink(missing_ok=True)
