"""The one wsfs this app runs: its database, its blob store, its controllers.

BUILT ON FIRST USE, never at import. `get_backend` is what the routes depend
on and what an in-process caller (`main.place`, `main.clone`) reaches; the
router's lifespan calls it at startup, so a blob store that cannot be reached
still stops the app from starting. Importing this module -- or the routers,
which `generate_client.py` does only to describe them -- connects to nothing.
"""

from __future__ import annotations

import functools
import os
from dataclasses import dataclass
from pathlib import Path
from typing import final

from database.root import Database, db

from .blobs import Blobs, FilesystemBlobs, S3Blobs
from .controller import ControllerRegistry
from .host import Errands, IHost, from_environment
from .service import Workspaces
from .watch import Watcher

HEARTBEAT_SECONDS: float = 15.0
GRACE_SECONDS: float = 30.0
MAX_BLOB_BYTES: int = 64 * 1024 * 1024


@final
@dataclass(frozen=True)
class Backend:
    """One wsfs, bound: its schema, where it stores things, and who serializes
    writes to it."""

    schema: Workspaces
    database: Database
    blobs: Blobs
    registry: ControllerRegistry
    heartbeat_seconds: float
    max_blob_bytes: int
    host: IHost
    errands: Errands
    """What the host is told once something is committed."""
    watcher: Watcher


def blob_store() -> Blobs:
    """S3 when BLOB_S3_BUCKET is set, otherwise a directory on this disk."""
    bucket = os.environ.get("BLOB_S3_BUCKET")
    if not bucket:
        return FilesystemBlobs(Path("./blobs"))
    store = S3Blobs.connect(
        bucket,
        prefix=os.environ.get("BLOB_S3_PREFIX", ""),
        region=os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION"),
        endpoint_url=os.environ.get("BLOB_S3_ENDPOINT_URL") or None,
        access_key_id=os.environ.get("BLOB_S3_ACCESS_KEY_ID") or None,
        secret_access_key=os.environ.get("BLOB_S3_SECRET_ACCESS_KEY") or None,
    )
    store.check()
    return store


@functools.cache
def get_backend() -> Backend:
    """The backend, built once per process from the app's database, the blob
    store and the documents' host that the environment names (`host.py`),
    watching the files the app names (`routes/watched.py`). The watcher hears of every commit
    from the controllers, and tells their streams what it makes of them."""
    # The app's, and imported here rather than at the top: the app's
    # modules import this package.
    from routes.watched import KINDS, PEOPLE, WATCHES

    schema = Workspaces()
    watcher = Watcher(db, schema, kinds=KINDS, watches=WATCHES, people=PEOPLE)
    registry = ControllerRegistry(
        db, schema.stream, grace_seconds=GRACE_SECONDS, commit_listener=watcher.note_commit
    )
    watcher.tell = registry.tell
    host = from_environment()
    return Backend(
        schema=schema,
        database=db,
        blobs=blob_store(),
        registry=registry,
        heartbeat_seconds=HEARTBEAT_SECONDS,
        max_blob_bytes=MAX_BLOB_BYTES,
        host=host,
        errands=Errands(host),
        watcher=watcher,
    )


def is_built() -> bool:
    """Whether `get_backend` has run: what shutdown asks before putting it down."""
    return get_backend.cache_info().currsize > 0


async def backend_dependency() -> Backend:
    """`get_backend`, as the routes' dependency.

    A coroutine so that FastAPI calls it on the event loop: a plain function
    dependency is run in a worker thread, which is a thread hop per request
    for what is, after the first call, a cache hit.
    """
    return get_backend()
