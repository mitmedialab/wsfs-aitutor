"""Each file's Yjs document, which is what the file says while people type in it.

A FILE HAS A DOCUMENT FROM THE FIRST TIME ANYBODY OPENS IT, and from then on
the file's text is the document's: both are written in one transaction, under
the workspace's lock. It holds the characters themselves, each under the name
its author's browser gave it, so what a browser or a collaboration service
sends a second time changes nothing, and nothing that anybody lost has to be
found again by comparing texts.

WHAT IS STORED is changes. Every version of the text that changed the document
carries that change (`models.TextContent.update`), and a run of them is now and
then stored again as one piece (`models.DocumentPiece`), so that a file saved
ten thousand times is not read back in ten thousand steps. The first piece is
the document's seed: the text of the version it began at.

IT HAS A NAME (`Document.name`), and whatever holds characters of it says which
it has: a browser's copy, a save, a room, what the stream says of a version.
Nearly every file has one document for good. But one may be made again: its
pieces were damaged, or the database went back to before anybody had opened the
file. Those are other characters, though the text is the same, and whoever
merged them with the first ones would have everything twice.

IN MEMORY, the documents last used are kept open (`Documents`). A unit of work
TAKES the document out, and only a commit puts it back: after anything else the
one in memory may hold what the database doesn't, and it is read again.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections import OrderedDict
from collections.abc import Sequence
from secrets import randbits
from typing import Any, final
from uuid import UUID, uuid4

from pycrdt import Doc, TransactionEvent, merge_updates
from pycrdt import Text as SharedText
from sqlmodel import col, delete, desc, select
from sqlmodel.ext.asyncio.session import AsyncSession

from utils.storable import REPLACEMENT

from .merge import Edit, in_bytes, join_nearest
from .models import Deletion, DocumentPiece, TextContent
from .text import DamagedText, Text
from .updates import CONTENT, read_state, read_update

_log = logging.getLogger(__name__)

PIECE = 100
"""How many versions' changes are read one by one before they are made a piece."""

MOST_READ = 100_000_000
"""How many bytes one change of a document may have pycrdt walk: a tenth of a
second. Each place that is edited has it read the text up to there, so this is
how many places are edited one by one: a hundred in a text of a megabyte, all of
them in anything a person writes. See `merge.join_nearest`."""

MOST_IN_MEMORY = 4 * 1024 * 1024
"""How many bytes of changes the documents kept open were read from. One that was
edited here and there twenty thousand times takes some twenty times its bytes, so
this is at most some 90 MB; one typed from top to bottom takes about its bytes."""


_LINE_END = re.compile(r"\r\n?")
_UNSTORABLE = re.compile(r"\r\n?|\x00")


def line_feeds(text: str) -> str:
    """`text` with "\\n" at the end of every line, which is how lines end in an
    editor (`frontend/src/lib/line-ends.ts`)."""
    return _LINE_END.sub("\n", text)


class Incomplete(Exception):
    """An update that builds on characters the document hasn't got. Nothing of
    it is taken: whoever sent it is asked for all they have since `state`."""

    def __init__(self, state: bytes) -> None:
        super().__init__("an update builds on characters that are not there")
        self.state = state


def open_document(*updates: bytes) -> Doc[Any]:
    """The document that `updates` make, to be read or typed in.

    Under a client id of 32 bits, as browsers' are. pycrdt's own have 53, and
    Y-Sweet (0.9.1) reads only 32 of them: what was typed here would come back
    as other characters, and be said twice."""
    doc: Doc[Any] = Doc(client_id=randbits(32))
    doc[CONTENT] = SharedText()
    for update in filter(None, updates):
        doc.apply_update(update)
    return doc


def build_seed(text: str) -> bytes:
    """A new document saying `text`, WITH LINE FEEDS, whatever the text has. An
    editor ends every line one way, so with a "\\r" in the document all that is
    typed below it goes in a character too early. The file itself stays as it is
    until somebody writes it."""
    doc = open_document()
    doc[CONTENT] += line_feeds(text)
    return doc.get_update()


@final
class Document:
    """One file's document, open, and the stored version it says."""

    def __init__(self, name: UUID) -> None:
        self.name = name
        """No two documents have the same, of one file or of two."""
        self._doc = open_document()
        _ = self._doc.observe(self._note)
        self._news: list[bytes] = []
        self._text = ""
        self._is_read = True
        self.version: UUID | None = None
        self.position = 0
        self.loose = 0
        """How many versions' changes are not in a piece."""
        self.weight = 0
        """The bytes of changes it was made from."""
        self.unlike: str | None = None
        """What the file says, where its lines end otherwise than here: it was
        opened, and nobody has written it since."""

    def _note(self, event: TransactionEvent) -> None:
        self._news.append(event.update)
        self._is_read = False
        self.weight += len(event.update)

    @property
    def text(self) -> str:
        if not self._is_read:
            self._text, self._is_read = str(self._doc[CONTENT]), True
        return self._text

    @property
    def file_text(self) -> str:
        """What the file says, at `version`."""
        return self.text if self.unlike is None else self.unlike

    @property
    def state(self) -> bytes:
        """What it holds, as a Yjs state vector."""
        return self._doc.get_state()

    def encode(self, state: bytes | None = None) -> bytes:
        """What it holds beyond `state` (a Yjs state vector), or all of it, as
        one update."""
        return self._doc.get_update(state)

    def absorb(self, update: bytes) -> None:
        """Add what of `update` fits: what builds on characters that aren't
        here waits for them, and isn't said meanwhile (`text`, `collect`).
        Raises `NotAnUpdate`."""
        if update:
            self._doc.apply_update(read_update(update).data)

    def take_in(self, update: bytes) -> None:
        """Add all of `update`. Raises `NotAnUpdate`, and `Incomplete`; the
        document is then no good any more."""
        before, read = self.state, read_update(update)
        self._doc.apply_update(read.data)
        known = read_state(self.state)
        if any(end > known.get(client, 0) for client, end in read.ends.items()):
            raise Incomplete(before)

    def edit(self, edits: Sequence[Edit]) -> None:
        """Make `edits` of its text, given in order and each placed in the text
        as it is now."""
        if not edits:
            return
        text = self._doc[CONTENT]
        with self._doc.transaction():
            most = max(1, MOST_READ // max(1, len(self.text)))
            for edit in in_bytes(self.text, join_nearest(self.text, edits, most)):
                if edit.remove:
                    del text[edit.at : edit.at + edit.remove]
                if edit.insert:
                    text.insert(edit.at, edit.insert)

    def make_storable(self) -> None:
        """Take out what a file's text doesn't have: a "\\r", which a browser
        that isn't this app's may have typed, and U+0000, which no Postgres
        column takes (`utils/storable.py`)."""
        if "\r" not in self.text and "\x00" not in self.text:
            return
        self.edit(
            [
                Edit(at=one.start(), remove=len(one[0]), insert=REPLACEMENT if one[0] == "\x00" else "\n")
                for one in _UNSTORABLE.finditer(self.text)
            ]
        )

    def collect(self) -> bytes | None:
        """What was new to it since this was last asked, as one update."""
        news, self._news = self._news, []
        return merge_updates(*news) if news else None


@final
class Documents:
    """Every file's document: stored, and the last ones used open in memory.

    Everything here but `peek` is asked in a transaction that holds the
    workspace's lock (`stream.Positions`), so nobody else is changing what it
    reads."""

    def __init__(self, text: Text, *, most: int = MOST_IN_MEMORY) -> None:
        self._text = text
        self._most = most
        self._open: OrderedDict[UUID, Document] = OrderedDict()

    def peek(self, entry: UUID, version: UUID) -> Document | None:
        """The document if it is in memory and says `version`. For reading, and
        before anything else is awaited: it belongs to whoever takes it."""
        document = self._open.get(entry)
        return document if document is not None and document.version == version else None

    async def take(self, session: AsyncSession, entry: UUID) -> Document | None:
        """The file's document, or None if nobody ever opened the file. `keep`
        gives it back, once what was done to it is committed."""
        standing = await self._find_text(session, entry)
        if standing is None:
            return None
        document = self._open.pop(entry, None)
        if document is None or document.version != standing[0]:
            document = await self._load(session, entry, *standing)
            if document is not None and not await self._says_what_the_file_does(session, entry, document):
                _log.error("entry %s: its document did not say what the file does; made again from its text", entry)
                document = await self.begin(session, entry)
        return document

    async def begin(self, session: AsyncSession, entry: UUID) -> Document:
        """A new document that says what the file does: for a file nobody had
        opened, or one whose document was damaged.

        A file that was made empty, and is as it was made, has a document named
        after the file: nobody had typed anything, so there are no other
        characters to take for these. A browser that has just made a file can so
        name its document without asking (`Rooms.documentOf` in the frontend)."""
        standing = await self._find_text(session, entry)
        assert standing is not None, "only a file that holds text has a document"
        version, position = standing
        text = await self._text.at(session, entry, position)
        is_as_made = not text and await session.get(Deletion, version) is not None
        name = entry if is_as_made else uuid4()
        await session.exec(delete(DocumentPiece).where(col(DocumentPiece.entry_id) == entry))
        session.add(DocumentPiece(entry_id=entry, document=name, position=position, update=build_seed(text)))
        await session.flush()
        document = await self._load(session, entry, version, position)
        assert document is not None
        document.unlike = text if "\r" in text else None
        return document

    def keep(self, entry: UUID, document: Document) -> None:
        """Keep it open for the next to take. AFTER THE COMMIT."""
        self._open[entry] = document
        self._open.move_to_end(entry)
        weight = sum(one.weight for one in self._open.values())
        while weight > self._most and len(self._open) > 1:
            _, oldest = self._open.popitem(last=False)
            weight -= oldest.weight

    async def note_version(self, session: AsyncSession, document: Document, row: TextContent) -> None:
        """`row`, just appended, is what the document says now."""
        document.version, document.position, document.unlike = row.id, row.position, None
        document.loose += row.update is not None
        if document.loose >= PIECE:
            await self._make_piece(session, document, row.entry_id)

    async def _make_piece(self, session: AsyncSession, document: Document, entry: UUID) -> None:
        updates = await self._read_loose(session, entry)
        update = merge_updates(*updates)
        session.add(DocumentPiece(entry_id=entry, document=document.name, position=document.position, update=update))
        await session.flush()
        document.loose = 0

    async def _find_text(self, session: AsyncSession, entry: UUID) -> tuple[UUID, int] | None:
        """The file's newest version that was text, and its position."""
        return (
            await session.exec(
                select(TextContent.id, TextContent.position)
                .where(col(TextContent.entry_id) == entry)
                .order_by(desc(col(TextContent.position)))
                .limit(1)
            )
        ).first()

    async def _read_loose(self, session: AsyncSession, entry: UUID) -> list[bytes]:
        """The changes stored since the last piece, oldest first."""
        last = (
            select(col(DocumentPiece.position))
            .where(col(DocumentPiece.entry_id) == entry)
            .order_by(desc(col(DocumentPiece.position)))
            .limit(1)
            .scalar_subquery()
        )
        updates = await session.exec(
            select(TextContent.update)
            .where(
                col(TextContent.entry_id) == entry,
                col(TextContent.position) > last,
                col(TextContent.update).is_not(None),
            )
            .order_by(col(TextContent.position))
        )
        return [update for update in updates if update is not None]

    async def _load(self, session: AsyncSession, entry: UUID, version: UUID, position: int) -> Document | None:
        pieces = (
            await session.exec(
                select(DocumentPiece.document, DocumentPiece.update)
                .where(col(DocumentPiece.entry_id) == entry)
                .order_by(col(DocumentPiece.position))
            )
        ).all()
        if not pieces:
            return None
        document = Document(pieces[0][0])
        document.version, document.position = version, position
        loose = await self._read_loose(session, entry)
        document.loose = len(loose)
        try:
            for _, update in pieces:
                document.take_in(update)
                # In steps, with the event loop let go between them: a thread
                # wouldn't, since pycrdt holds on to the interpreter.
                await asyncio.sleep(0)
            for update in loose:
                document.take_in(update)
        except (Incomplete, ValueError) as damage:
            _log.error("entry %s: its document can't be read back whole: %r", entry, damage)
        _ = document.collect()
        return document

    async def _says_what_the_file_does(self, session: AsyncSession, entry: UUID, document: Document) -> bool:
        """They are written together, so but for the line ends of a file that was
        only opened they differ only if one of them was damaged. A text that
        can't be read at all is said by its document."""
        try:
            text = await self._text.at(session, entry, document.position)
        except DamagedText as damage:
            _log.error("entry %s: %s; its document says what the file does", entry, damage)
            return True
        document.unlike = text if "\r" in text else None
        return line_feeds(text) == document.text
