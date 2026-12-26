"""Nobody loses work, and nobody's work is said twice, whatever goes wrong.

Random histories of one open file, put through the real backend: three people
type and delete, a fourth may only read, programs write, and all the while the
service goes back in time, loses its room or is away, requests are aborted
before they are committed, answers are lost after, tabs die, second tabs open,
event streams fall behind and break off, and the backend is restarted. Nobody
relies on anything but the database and their own disk.

EVERY WORD TYPED IS MARKED, so what became of it can be counted. When all is
quiet, the file, its document as read back from the database, the room and
every browser say the same, those that were open all along too, which hear of
the last saves by the event stream alone; each word nobody deleted is in it once, and each
that somebody deleted is in it no more. Nor did a stored document ever have to
be made again (`Documents.take`), which would hide the rest.

A history that fails names its seed. `BREAKS` are the faults the test has to
catch: each takes one guarantee out of the backend (`python -m pytest ... -k
notices`), so that a change to the test can't make it blind. More histories
than the usual few are run with `PROTOCOL_SEEDS=0-400`.
"""

from __future__ import annotations

import os
import random
import re
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from conftest import TestSession, TestStudent, TestWorkspace
from wsfs import documents, service, stream
from wsfs.documents import Documents
from wsfs.merge import Change
from wsfs.text import DamagedText
from wsfs.updates import Update

from .open_files import SERVICES, Browser, Disk, Lost, World, make_world, text_in

STEPS = 40
FIRST, LAST = map(int, os.environ.get("PROTOCOL_SEEDS", "0-7").split("-"))
WORD = re.compile(r"<\d+>")


class Aborted(Exception):
    """The backend died before the commit."""


class _History:
    def __init__(self, world: World, seed: int, aborts: "_Aborts", *, makes_it_again: bool = False) -> None:
        self.makes_it_again = makes_it_again
        self.world, self.random, self.aborts = world, random.Random(seed), aborts
        self.number = 0
        self.alive: set[str] = set()
        self.gone: set[str] = set()
        self.written_over: dict[str, str] = {}
        """A program's word, and the one it wrote over it. The two share their
        brackets, so whoever deletes the first takes a piece out of the second."""
        self.typed: dict[Browser, set[str]] = {}
        """What was typed in each tab, whose next save says all of that."""
        self.disks = [Disk() for _ in range(3)]
        self.others: list[Browser] = []
        """Second tabs, and somebody who may only read."""
        self.saved_rooms: dict[str, list[bytes]] = {}
        """What each room held at times."""
        self.did: list[str] = []

    async def run(self) -> None:
        _ = await self.world.create_file("one\ntwo\nthree\n")
        self.world.streams_lag = True
        self.tabs = [await Browser(self.world, disk).open() for disk in self.disks]
        self.others = [await Browser(self.world, writable=False).open()]
        for _ in range(STEPS):
            step = self.random.choices(
                [
                    self.type, self.delete, self.save, self.hear, self.follow, self.write,
                    self.write_with_a_stale_room, self.set_the_room_back, self.note_the_room, self.crash,
                    self.lose_the_stream, self.open_a_second_tab, self.restart, self.lose_the_queue,
                    self.world.make_the_document_again,
                ],
                weights=[10, 3, 6, 6, 6, 3, 1, 2, 2, 2, 1, 1, 1, 1, 2 if self.makes_it_again else 0],
            )[0]
            self.did.append(step.__name__)
            await step()
        await self.settle_down()

    def new_word(self) -> str:
        self.number += 1
        word = f"<{self.number}>"
        self.alive.add(word)
        return word

    def edge(self, text: str) -> int:
        """Somewhere that isn't inside a word."""
        return self.random.choice([0, *(found.end() for found in re.finditer(r"<\d+>|\n", text))])

    async def type(self) -> None:
        self.type_in(self.random.choice(self.tabs))

    def type_in(self, tab: Browser) -> None:
        word = self.new_word()
        tab.type(word + self.random.choice(["", "", "\n"]), self.edge(tab.text()))
        self.typed.setdefault(tab, set()).add(word)

    async def delete(self) -> None:
        tab = self.random.choice(self.tabs)
        if words := WORD.findall(tab.text()):
            word = self.random.choice(words)
            tab.delete(word)
            self.gone.add(word)
            self.forget(word)

    def forget(self, word: str | None) -> None:
        while word is not None:
            self.alive.discard(word)
            word = self.written_over.get(word)

    async def save(self) -> None:
        """Once it is answered, the file says all that was ever typed in that tab."""
        tab = self.random.choice(self.tabs)
        self.aborts.next = self.random.choice([None, None, None, "applied", "commit"])
        try:
            await tab.save(hears=self.random.random() > 0.2)
        except (Aborted, Lost):
            return
        finally:
            self.aborts.next = None
        missing = (self.typed.get(tab, set()) & self.alive) - {*WORD.findall(await self.world.text())} - self.kept()
        assert not missing, f"answered for, and not in the file: {missing}"

    def kept(self) -> set[str]:
        """What was typed in a document that the file no longer has: in its
        author's history, or at least on the machine it was typed on."""
        texts = [text for tab in [*self.tabs, *self.others] for text in tab.disk.drafts]
        copies = [
            text_in(*copy)
            for tab in [*self.tabs, *self.others]
            for name, copy in tab.disk.copies.items()
            if name != self.world.named
        ]
        return {*WORD.findall("".join([*texts, *copies]))}

    async def hear(self) -> None:
        """The service carries typing to and from one tab."""
        self.random.choice([*self.tabs, *self.others]).sync()

    async def follow(self) -> None:
        """The event stream reaches one tab, in the room or not."""
        await self.random.choice([*self.tabs, *self.others]).follow()

    async def lose_the_stream(self) -> None:
        await self.random.choice([*self.tabs, *self.others]).reconnect()

    async def write(self) -> None:
        """A program adds a line, at the start of one or in place of one of its own."""
        version, text = await self.world.read()
        lines = text.splitlines(keepends=True)
        own = [at for at, line in enumerate(lines) if line.startswith("#")]
        word = self.new_word()
        if own and self.random.random() < 0.4:
            at = self.random.choice(own)
            for old in WORD.findall(lines[at]):
                if old not in self.alive:
                    self.forget(word)
                self.alive.discard(old)  # what it replaces may go, and may stay if somebody typed in it
                self.gone.discard(old)
                self.written_over[old] = word
            lines[at] = f"# {word}\n"
        else:
            # Not after a line with no end: that would change the line, and two
            # who change one line at once are given both of theirs.
            places = len(lines) + (text == "" or text.endswith("\n"))
            lines.insert(self.random.randrange(places), f"# {word}\n")
        self.aborts.next = self.random.choice([None, None, None, None, "applied", "commit"])
        try:
            _ = await self.world.write("".join(lines), over=version)
        except Aborted:
            self.alive.discard(word)
        finally:
            self.aborts.next = None

    async def write_with_a_stale_room(self) -> None:
        """...while the service can't be asked."""
        self.world.away = True
        await self.write()
        self.world.away = False

    async def set_the_room_back(self) -> None:
        self.world.go_back(self.random.choice([b"", *self.saved_rooms.get(self.world.room, [])]))

    async def note_the_room(self) -> None:
        self.saved_rooms.setdefault(self.world.room, []).append(self.world.on_disk())

    async def crash(self) -> None:
        """A tab dies, and opens again on what its machine kept, whether or
        not the service can be reached, or the backend answers."""
        at = self.random.randrange(len(self.tabs))
        self.tabs[at].close()
        self.world.away = self.random.random() < 0.3
        self.tabs[at] = await Browser(self.world, self.disks[at]).open(asks=self.random.random() < 0.6)
        self.world.away = False

    async def open_a_second_tab(self) -> None:
        """...which is typed in, and saves that or doesn't."""
        tab = await Browser(self.world, self.random.choice(self.disks)).open()
        tab.type(self.new_word(), self.edge(tab.text()))
        self.others.append(tab)
        if self.random.random() < 0.5:
            tab.capture()

    async def lose_the_queue(self) -> None:
        """A browser drops what waited to be saved, and is typed in again."""
        tab = self.random.choice(self.tabs)
        tab.capture()
        tab.disk.queue.clear()
        self.type_in(tab)

    async def restart(self) -> None:
        self.world.restart_backend()

    async def settle_down(self) -> None:
        self.world.away = self.random.random() < 0.5
        self.others += self.tabs
        self.tabs = [await Browser(self.world, disk).open(asks=self.random.random() < 0.6) for disk in self.disks]
        for _ in range(2):
            for tab in self.tabs:
                await tab.save()
                tab.sync()
        text = await self.world.text()
        for tab in [*self.tabs, *self.others]:
            # Each backend that was started again to find the document damaged cut every stream.
            await (tab.reconnect() if self.makes_it_again else tab.follow())
        self.world.restart_backend()
        newcomer = await Browser(self.world).open()
        assert newcomer.text() == text, "the document isn't what the file says"
        assert self.world.away or self.world.room_text() == text, "the room isn't what the file says"
        for tab in [*self.tabs, *self.others]:
            assert tab.text() == text, "a browser isn't what the file says"
        found = WORD.findall(text)
        assert not (lost := self.alive - {*found} - self.kept()), f"lost: {lost}"
        assert len({*found}) == len(found), f"said twice: {found}"
        # A deletion nobody had saved goes with the document it was made in.
        if not self.makes_it_again:
            assert not (back := self.gone & {*found}), f"back: {back}"


class _Aborts:
    next: str | None = None
    """Where the next transaction fails: "applied" (to the document, and
    nothing is stored) or "commit"."""


@pytest.fixture
async def run_history(
    test_session: TestSession,
    test_student: TestStudent,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> Callable[..., Awaitable[None]]:
    aborts = _Aborts()

    def may_abort(owner: type, name: str, where: str) -> None:
        go_on = getattr(owner, name)

        async def abort_or(*given: Any) -> Any:
            if aborts.next == where:
                aborts.next = None
                raise Aborted
            return await go_on(*given)

        monkeypatch.setattr(owner, name, abort_or)

    may_abort(Documents, "note_version", "applied")
    may_abort(service.Submission, "commit", "commit")

    async def run(seed: int, *, makes_it_again: bool = False) -> None:
        world = await make_world(test_session, test_student, test_workspace, SERVICES[seed % len(SERVICES)])
        history = _History(world, seed, aborts, makes_it_again=makes_it_again)
        caplog.clear()
        try:
            await history.run()
            damaged = [record.getMessage() for record in caplog.records if record.name == documents.__name__]
            assert makes_it_again or not damaged, "a stored document had to be made again"
        except AssertionError as failure:
            raise AssertionError(f"seed {seed}: {failure}\n{' '.join(history.did)}") from failure

    return run


@pytest.mark.parametrize("first", range(FIRST, LAST + 1, 4))
async def test_whatever_goes_wrong_every_word_is_there_once(
    run_history: Callable[..., Awaitable[None]], monkeypatch: pytest.MonkeyPatch, first: int
) -> None:
    monkeypatch.setattr(documents, "PIECE", 5)  # so that pieces are made and read
    monkeypatch.setattr(stream, "MOST_UPDATE", 60)  # and some writes have to be asked for
    for seed in range(first, min(first + 4, LAST + 1)):
        await run_history(seed)


async def test_a_document_made_again_and_again_says_nothing_twice(
    run_history: Callable[..., Awaitable[None]], monkeypatch: pytest.MonkeyPatch
) -> None:
    """...while all the rest goes wrong. What was typed in the last one and not
    saved is in its author's history."""
    monkeypatch.setattr(documents, "PIECE", 5)
    for seed in range(FIRST, LAST + 1):
        await run_history(seed, makes_it_again=True)


def _keep_after_a_failure(patch: pytest.MonkeyPatch) -> None:
    """A document that holds what was never committed is used again."""
    take = Documents.take

    async def take_and_leave(self: Documents, session: Any, entry: Any) -> Any:
        document = await take(self, session, entry)
        if document is not None:
            self._open[entry] = document  # pyright: ignore[reportPrivateUsage]
        return document

    patch.setattr(Documents, "take", take_and_leave)


def _take_what_has_a_gap(patch: pytest.MonkeyPatch) -> None:
    patch.setattr(documents, "read_update", lambda update: Update(update, {}))


def _forget_what_was_typed_when_a_program_writes(patch: pytest.MonkeyPatch) -> None:
    """The program's whole text, instead of the change it made."""

    def replaced(live: str, change: Any) -> Any:
        return merge(live, Change(before=live, after=change.after))

    merge = service.merge
    patch.setattr(service, "merge", replaced)


def _tell_nobody_what_was_written(patch: pytest.MonkeyPatch) -> None:
    """Only that something was."""
    patch.setattr(stream, "_change_in", lambda rows: ("AAA=", rows[0].document))


def _take_saves_of_another_document(patch: pytest.MonkeyPatch) -> None:
    take_in = service._take_in  # pyright: ignore[reportPrivateUsage]

    def take_in_anyway(submission: Any, document: Any, request: Any) -> Any:
        return take_in(submission, document, request.model_copy(update={"document": document.name}))

    patch.setattr(service, "_take_in", take_in_anyway)


BREAKS: list[Callable[[pytest.MonkeyPatch], None]] = [
    _keep_after_a_failure,
    _take_what_has_a_gap,
    _forget_what_was_typed_when_a_program_writes,
    _tell_nobody_what_was_written,
    _take_saves_of_another_document,
]


@pytest.mark.parametrize("broken", BREAKS, ids=lambda broken: broken.__name__.strip("_"))
async def test_it_notices(
    run_history: Callable[..., Awaitable[None]],
    monkeypatch: pytest.MonkeyPatch,
    broken: Callable[[pytest.MonkeyPatch], None],
) -> None:
    broken(monkeypatch)
    with pytest.raises((AssertionError, DamagedText)) as noticed:
        for seed in range(40):
            await run_history(seed, makes_it_again=broken is _take_saves_of_another_document)
    print(noticed.value)
