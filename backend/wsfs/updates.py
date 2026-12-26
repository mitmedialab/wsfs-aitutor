"""What a Yjs update says, read byte by byte before any library is given it.

ANYBODY WHO MAY TYPE IN A FILE CAN SEND ANY BYTES, as a save, or to everybody
in its room. pycrdt (0.14) takes them at their word: 18 bytes with half a
letter in a string end the process, for everybody, and so do lists nested deep
enough. Others are applied, and only then raise something that is no
`Exception`. And a text can hold what its string doesn't show (a picture, a
mark, a text in the text), after which every edit placed by counting characters
lands beside where it was meant.

A file's document is one text, `content`, and all anybody does to it is type
and delete. ANYTHING ELSE IS READ AS DELETED ALREADY. It can't be refused: once
somebody has put it in a room it is in every page's document, and so in all that
any of them saves. Deleted, it still has its numbers, which what was typed
beside it builds on, and the pages delete it too when they are told.

The format is Yjs's first (`encodeStateAsUpdate`): for each client its structs,
then what was deleted.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import final

CONTENT = "content"
"""The name of the document's shared text, which the browser's editor binds to."""

MOST_CLIENT = 2**32 - 1
"""The greatest client id: Yjs makes them of 32 bits, and Y-Sweet reads no more."""

_GONE, _DELETED, _JSON, _BYTES, _TEXT, _EMBED, _FORMAT, _TYPE, _ANY, _DOCUMENT, _SKIPPED = range(11)
_KIND, _HAS_ORIGIN, _HAS_RIGHT_ORIGIN, _HAS_KEY = 0x1F, 0x80, 0x40, 0x20
_XML_ELEMENT, _XML_HOOK, _LAST_TYPE = 3, 5, 6

_ELSEWHERE = b"\x01\x09elsewhere"
"""In a shared type that nobody reads: where all is said to be that was not in the
text. What was in a list, say, can't stay there, since the list is deleted."""

_Place = tuple[int, int]
"""A character: whose it is, and its number."""


class NotAnUpdate(ValueError):
    """Bytes that no editor's document would be sent as."""


@final
class _Reader:
    def __init__(self, data: bytes) -> None:
        self._data = data
        self.at = 0

    @property
    def is_done(self) -> bool:
        return self.at == len(self._data)

    def byte(self) -> int:
        if self.is_done:
            raise NotAnUpdate("it ends too early")
        self.at += 1
        return self._data[self.at - 1]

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

    def place(self) -> _Place:
        return self.client(), self.number()

    def string(self) -> bytes:
        return self.bytes(self.number())

    def bytes(self, size: int) -> bytes:
        self.at += size
        if self.at > len(self._data):
            raise NotAnUpdate("it ends too early")
        return self._data[self.at - size : self.at]

    def pass_values(self, count: int) -> None:
        """Go past `count` values of a list or a map, however deep they are in
        each other."""
        open_ones = [(count, False)]
        while open_ones:
            left, is_named = open_ones.pop()
            if not left:
                continue
            open_ones.append((left - 1, is_named))
            if is_named:
                _ = self.string()
            match self.byte():
                case 127 | 126 | 121 | 120:  # undefined, null, false, true
                    pass
                case 125:  # a whole number
                    _ = self.number()
                case 124:  # a number of 32 bits
                    _ = self.bytes(4)
                case 123 | 122:  # one of 64
                    _ = self.bytes(8)
                case 119 | 116:  # a string, bytes
                    _ = self.string()
                case (118 | 117) as kind:  # a map, a list
                    open_ones.append((self.number(), kind == 118))
                case _:
                    raise NotAnUpdate("a value is of no kind")

    def count_content(self, kind: int) -> int:
        """Go past what a struct holds that is no text; answers how many
        characters it counts for."""
        if kind == _DELETED:
            return self.count()
        if kind in (_JSON, _ANY):
            count = self.count()
            if kind == _ANY:
                self.pass_values(count)
            else:
                for _ in range(count):
                    _ = self.string()
            return count
        if kind == _TYPE:
            if (made := self.number()) > _LAST_TYPE:
                raise NotAnUpdate("a shared type is of no kind")
            if made in (_XML_ELEMENT, _XML_HOOK):
                _ = self.string()
        elif kind in (_BYTES, _EMBED, _FORMAT, _DOCUMENT):
            _ = self.string()
            if kind == _FORMAT:
                _ = self.string()
            elif kind == _DOCUMENT:
                self.pass_values(1)
        else:
            raise NotAnUpdate("a struct is of no kind")
        return 1

    def since(self, began: int) -> bytes:
        """What was read since it was at `began`."""
        return self._data[began : self.at]


@final
class _Writer:
    """The structs of one client again, with the letters that somebody typed
    one after another as one string, which is what Yjs makes of them in time."""

    def __init__(self) -> None:
        self.written: list[bytes] = []
        self._head = b""
        """What the string being gathered begins with, up to its letters."""
        self._strings: list[bytes] = []
        self._right: _Place | None = None

    def add(self, struct: bytes) -> None:
        self._finish()
        self.written.append(struct)

    def type(self, head: bytes, string: bytes, right: _Place | None, *, goes_on: bool) -> None:
        """`goes_on`: it was typed just behind the struct before it."""
        if goes_on and self._strings and right == self._right:
            self._strings.append(string)
            return
        self._finish()
        self._head, self._strings, self._right = head, [string], right

    def finish(self) -> list[bytes]:
        self._finish()
        return self.written

    def _finish(self) -> None:
        if self._strings:
            string = b"".join(self._strings)
            self.written.append(self._head + _write_number(len(string)) + string)
            self._strings = []


def _write_number(value: int) -> bytes:
    written = bytearray()
    while value > 0x7F:
        written.append(value & 0x7F | 0x80)
        value >>= 7
    written.append(value)
    return bytes(written)


def _read_struct(reader: _Reader, client: int, clock: int, writer: _Writer) -> int:
    """One struct, which `writer` is given; answers how many characters it is
    long, as Yjs counts them."""
    began = reader.at
    info = reader.byte()
    kind = info & _KIND
    if kind in (_GONE, _SKIPPED):
        length = reader.count()
        writer.add(reader.since(began))
        return length
    left = reader.place() if info & _HAS_ORIGIN else None
    right = reader.place() if info & _HAS_RIGHT_ORIGIN else None
    head = reader.since(began)[1:]
    is_typed = kind == _TEXT
    if left is None and right is None:
        # Only then does it say what it is in: otherwise it is in what those are.
        named = reader.at
        is_ours = (reader.string() if reader.number() == 1 else reader.place()) == CONTENT.encode()
        if info & _HAS_KEY:
            is_ours, _ = False, reader.string()
        head += reader.since(named) if is_ours else _ELSEWHERE
        is_typed = is_typed and is_ours
    string = reader.string() if kind == _TEXT else b""
    try:
        length = len(string.decode().encode("utf-16-le")) // 2 if string else reader.count_content(kind)
    except UnicodeDecodeError as error:
        raise NotAnUpdate("a string is not text") from error
    places = info & (_HAS_ORIGIN | _HAS_RIGHT_ORIGIN)
    if is_typed:
        writer.type(bytes((places | _TEXT,)) + head, string, right, goes_on=left == (client, clock - 1))
    else:
        writer.add(bytes((places | _DELETED,)) + head + _write_number(length))
    return length


@dataclass(frozen=True)
class Update:
    """An update that may be given to pycrdt."""

    data: bytes
    """What it says, in as few structs as it can be said in. Thirty thousand
    letters sent one by one (`Y.mergeUpdates` joins none) cost pycrdt half a
    gigabyte, since it copies the text so far at each: as one string, nothing."""
    ends: dict[int, int]
    """For each client that it names characters of, typed or deleted, the number
    just after the last of them: what a document has to have come to for all of
    the update to be in it."""


def read_update(data: bytes) -> Update:
    """Raises `NotAnUpdate`."""
    reader = _Reader(data)
    ends: dict[int, int] = {}

    def note(client: int, end: int) -> None:
        ends[client] = max(ends.get(client, 0), end)

    clients = reader.number()
    written = [_write_number(clients)]
    for _ in range(clients):
        structs, client, clock = reader.number(), reader.client(), reader.number()
        begins, writer = clock, _Writer()
        for _ in range(structs):
            clock += _read_struct(reader, client, clock, writer)
        note(client, clock)
        joined = writer.finish()
        written += [*map(_write_number, (len(joined), client, begins)), *joined]
    deletions = reader.at
    for _ in range(reader.number()):
        client = reader.client()
        for _ in range(reader.number()):
            note(client, reader.number() + reader.count())
    if not reader.is_done:
        raise NotAnUpdate("there is more after its end")
    return Update(b"".join([*written, reader.since(deletions)]), ends)


def read_state(state: bytes) -> dict[int, int]:
    """A Yjs state vector: how many characters of each client there are."""
    reader = _Reader(state)
    return {reader.number(): reader.number() for _ in range(reader.number())}
