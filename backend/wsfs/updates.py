"""What a Yjs update says, read byte by byte before any library is given it.

ANYBODY WHO MAY TYPE IN A FILE CAN SEND ANY BYTES, as a save, or to everybody
in its room. pycrdt (0.14) takes them at their word: 18 bytes with half a
letter in a string end the process, for everybody, and so do lists nested deep
enough. Others are applied, and only then raise something that is no
`Exception`. And a text can hold what its string doesn't show (a picture, a
mark, a text in the text), after which every edit placed by counting characters
lands beside where it was meant.

A file's document is one text, `content`, and all anybody does to it is type
and delete. So that is all an update may say here.

The format is Yjs's first (`encodeStateAsUpdate`): for each client its structs,
then what was deleted.
"""

from __future__ import annotations

from typing import final

CONTENT = "content"
"""The name of the document's shared text, which the browser's editor binds to."""

MOST_CLIENT = 2**32 - 1
"""The greatest client id: Yjs makes them of 32 bits, and Y-Sweet reads no more."""

_GONE, _DELETED, _TEXT, _SKIPPED = 0, 1, 4, 10
_KIND, _HAS_ORIGIN, _HAS_RIGHT_ORIGIN, _HAS_KEY = 0x1F, 0x80, 0x40, 0x20


class NotAnUpdate(ValueError):
    """Bytes that aren't an update of a text, or say more than typing does."""


@final
class _Reader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self._at = 0

    @property
    def is_done(self) -> bool:
        return self._at == len(self._data)

    def byte(self) -> int:
        if self.is_done:
            raise NotAnUpdate("it ends too early")
        self._at += 1
        return self._data[self._at - 1]

    def number(self) -> int:
        value = shift = 0
        while True:
            byte = self.byte()
            value |= (byte & 0x7F) << shift
            if not byte & 0x80:
                return value
            shift += 7
            if shift > 53:
                raise NotAnUpdate("a number is too large")

    def count(self) -> int:
        if (number := self.number()) < 1:
            raise NotAnUpdate("a length is nothing")
        return number

    def client(self) -> int:
        if (client := self.number()) > MOST_CLIENT:
            raise NotAnUpdate("a client id is too large")
        return client

    def text(self) -> str:
        size = self.number()
        data = self._data[self._at : self._at + size]
        if len(data) < size:
            raise NotAnUpdate("it ends too early")
        self._at += size
        try:
            return data.decode()
        except UnicodeDecodeError as error:
            raise NotAnUpdate("a string is not text") from error


def _read_struct(reader: _Reader) -> int:
    """One struct; answers how many characters it is long, as Yjs counts them."""
    info = reader.byte()
    kind = info & _KIND
    if kind in (_GONE, _SKIPPED):
        return reader.count()
    if kind not in (_DELETED, _TEXT):
        raise NotAnUpdate("it does more than type and delete")
    for flag in (_HAS_ORIGIN, _HAS_RIGHT_ORIGIN):
        if info & flag:
            _ = reader.client(), reader.number()
    if not info & (_HAS_ORIGIN | _HAS_RIGHT_ORIGIN):
        # Only then does it say what it is in: otherwise it is in what those are.
        if reader.number() != 1 or reader.text() != CONTENT or info & _HAS_KEY:
            raise NotAnUpdate("it is of something else than the text")
    if kind == _DELETED:
        return reader.count()
    if not (text := reader.text()):
        raise NotAnUpdate("a length is nothing")
    return len(text.encode("utf-16-le")) // 2


def read_ends(update: bytes) -> dict[int, int]:
    """For each client that `update` names characters of, typed or deleted, the
    number just after the last of them: what a document has to have come to for
    all of the update to be in it. Raises `NotAnUpdate`."""
    reader = _Reader(update)
    ends: dict[int, int] = {}

    def note(client: int, end: int) -> None:
        ends[client] = max(ends.get(client, 0), end)

    for _ in range(reader.number()):
        structs, client, clock = reader.number(), reader.client(), reader.number()
        for _ in range(structs):
            clock += _read_struct(reader)
        note(client, clock)
    for _ in range(reader.number()):
        client = reader.client()
        for _ in range(reader.number()):
            note(client, reader.number() + reader.count())
    if not reader.is_done:
        raise NotAnUpdate("there is more after its end")
    return ends


def read_state(state: bytes) -> dict[int, int]:
    """A Yjs state vector: how many characters of each client there are."""
    reader = _Reader(state)
    return {reader.number(): reader.number() for _ in range(reader.number())}
