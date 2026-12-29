"""What each person saw when they saved is kept to the letter, nobody loses
work, and nobody's work is said twice, whatever goes wrong.

Random histories of one open file, put through the real backend: three people
type and delete, a fourth may only read, programs write, and all the while the
documents' host is away, is started again and forgets what it hadn't stored,
does nothing it is told for a while, or stores something late; requests are
aborted before they are committed, answers are lost after, tabs die, whole
machines are left behind, second tabs open, event streams fall behind and break
off, and the backend is restarted. Nobody relies on anything but the database
and their own disk.

EACH SAVE READS BACK, by its own id, as exactly what was on its author's screen:
checked as it is answered, and again at the end.

NOBODY ELSE CHANGES THAT, OR WHAT WAS KEPT FOR SOMEBODY, by sending something
under their id, and what the other sent is kept too
(`somebody_sends_under_another_s_id`).

EVERY WORD TYPED IS MARKED, so what became of it can be counted. When all is
quiet, the file, its document as it is stored, the room and every browser say
the same, those that were open all along too, which hear of the last saves by
their connection to the host, or by the event stream alone where they have none;
each word nobody deleted is in it once, and each that somebody deleted is in it
no more.

A history that fails names its seed. `BREAKS` are the faults the test has to
catch: each takes one guarantee out of the backend (`python -m pytest ... -k
notices`), so that a change to the test can't make it blind. More histories
than the usual few are run with `PROTOCOL_SEEDS=0-400`.
"""

from __future__ import annotations

import os
import random
import re
from base64 import b64decode
from collections.abc import Awaitable, Callable
from datetime import timedelta
from typing import Any
from uuid import UUID

import pytest
from sqlalchemy import func
from sqlmodel import col, delete, select

from conftest import TestSession, TestStudent, TestWorkspace
from database.models.user import User
from database.root import db
from routes import internal_documents
from wsfs import documents, refusals, service, stream
from wsfs.contract import Acknowledgment, Delete, Operation, Refusal, Save, SeenVersions, TextBody, Undelete, Write
from wsfs.merge import Change
from wsfs.minted import mint
from wsfs.models import DocumentUpdate, FileDocument, RefusedText, TextContent, Waiting

from .open_files import Browser, Disk, Lost, World, make_world
from .saves import _write_bytes  # pyright: ignore[reportPrivateUsage]
from .stand_in_host import STAND_IN, StandInHost, open_document, text_of

STEPS = 45
FIRST, LAST = map(int, os.environ.get("PROTOCOL_SEEDS", "0-7").split("-"))
WORD = re.compile(r"<\d+>")


class Aborted(Exception):
    """The backend died before the commit."""


class _History:
    def __init__(self, world: World, seed: int, aborts: "_Aborts", *, begins_again: bool = False) -> None:
        self.begins_again = begins_again
        """Bytes are written over the text at times, and text over those."""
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
        self.left: list[Disk] = []
        self.others: list[Browser] = []
        """Second tabs, and somebody who may only read."""
        self.late: tuple[str, dict[str, Any]] | None = None
        """What the host stored, on its way."""
        self.over: set[UUID] = set()
        """The documents that ended."""
        self.classmate: UUID | None = None
        """Somebody else, who sends things under ids that aren't theirs."""
        self.did: list[str] = []

    @property
    def host(self) -> StandInHost:
        return self.world.host

    async def run(self) -> None:
        self.host.is_away = self.random.random() < 0.2
        _ = await self.world.create_file("one\ntwo\nthree\n")
        self.world.streams_lag = True
        self.tabs = [await Browser(self.world, disk).open() for disk in self.disks]
        self.others = [await Browser(self.world, writable=False).open()]
        steps: dict[Callable[[], Awaitable[None]], int] = {
            self.type: 10, self.delete: 3, self.save: 7, self.hear: 6, self.follow: 6, self.write: 3,
            self.host_stores: 4, self.host_goes_or_comes: 2, self.host_starts_again: 1, self.host_does_as_told_or_not: 1,
            self.host_asks_what_waits: 1, self.host_stores_late: 1, self.host_can_merge_or_not: 1,
            self.crash: 2, self.leave_the_machine: 1, self.lose_the_stream: 2, self.open_a_second_tab: 1,
            self.restart: 1, self.lose_the_queue: 1, self.begin_again: 2 if self.begins_again else 0,
            self.host_is_typed_in_or_not: 1, self.host_fails_to_ask: 1, self.save_nothing_new_unheard: 2,
            self.delete_and_bring_back_unheard: 1, self.save_unheard: 2,
            self.write_before_the_host_can_merge: 1, self.host_dies_with_a_write_on_its_way: 1,
            self.somebody_sends_under_another_s_id: 2,
        }  # fmt: skip
        for _ in range(STEPS):
            [step] = self.random.choices([*steps], weights=[*steps.values()])
            self.did.append(step.__name__)
            await step()
        await self.settle_down()

    # -- people --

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
        tab.type(word + self.random.choice(["", "", "\n", "🙂"]), self.edge(tab.text()))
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
        await self.save_in(self.random.choice(self.tabs))

    async def save_in(self, tab: Browser) -> bool:
        """Whether all of it was answered. What was typed in that tab is stored
        from then on, whatever becomes of its machine and the host."""
        self.aborts.next = self.random.choice([None, None, None, "commit"])
        queued = [save.transaction for save in tab.disk.queue]
        try:
            await tab.save(hears=self.random.random() > 0.2)
        except (Aborted, Lost):
            return False
        finally:
            self.aborts.next = None
        for version in [*queued, *([tab.since] if tab.since in self.world.sent else [])]:
            assert await self.world.read_version(version) == self.world.sent[version], "not what was on screen"
        stored = {*WORD.findall(await self.world.stored())}
        missing = (self.typed.get(tab, set()) & self.alive) - stored - await self.kept()
        assert not missing, f"answered for, and not stored: {missing}"
        return True

    def torn(self, text: str) -> set[str]:
        """The words a program wrote over a line of its own that are all there,
        with what somebody typed in that line meanwhile between their
        characters. A program's line keeps its brackets when its word changes,
        and whoever types in the old line before they have the new one types
        between characters that are gone: their words come out inside the new
        one, between any two of its characters (`<1>` made `<12>` has them
        between the 1 and the 2). Nothing of either is lost."""
        between = r"(?:<\d+>|🙂|\n)*"
        return {
            word
            for word in self.written_over.values()
            if re.search(between.join(re.escape(character) for character in word), text) is not None
        }

    async def kept(self) -> set[str]:
        """What was typed in a document that the file no longer has: in its
        author's history, or at least on the machine it was typed on. And what
        was in a save whose id had gone to somebody else by the time it came:
        in its author's history too."""
        beside = await self.world.beside()
        taken = {*WORD.findall("".join(text for why, text in beside if why == Refusal.ID_TAKEN))}
        if not self.begins_again:
            return taken
        texts = [text for why, text in beside if why in (Refusal.OTHER_DOCUMENT, Refusal.ID_TAKEN)]
        copies = [
            text_of(open_document(*copy))
            for disk in [*self.disks, *self.left, *(tab.disk for tab in self.others)]
            for name, copy in disk.copies.items()
            if name in self.over
        ]
        return {*WORD.findall("".join([*texts, *copies]))}

    async def hear(self) -> None:
        """Typing goes to and from one tab."""
        self.random.choice([*self.tabs, *self.others]).sync()

    async def follow(self) -> None:
        """The event stream reaches one tab, in the room or not."""
        await self.random.choice([*self.tabs, *self.others]).follow()

    async def lose_the_stream(self) -> None:
        await self.random.choice([*self.tabs, *self.others]).reconnect()

    async def crash(self) -> None:
        """A tab dies, and opens again on what its machine kept."""
        at = self.random.randrange(len(self.tabs))
        self.tabs[at].close()
        self.tabs[at] = await Browser(self.world, self.disks[at]).open()

    async def leave_the_machine(self) -> None:
        """Somebody goes on at another computer once everything is saved, and
        nobody comes back to this one."""
        at = self.random.randrange(len(self.tabs))
        if any(tab.disk is self.disks[at] for tab in self.others) or not await self.save_in(self.tabs[at]):
            return
        self.tabs[at].close()
        self.left.append(self.disks[at])
        self.disks[at] = Disk()
        self.tabs[at] = await Browser(self.world, self.disks[at]).open()

    async def open_a_second_tab(self) -> None:
        """...which is typed in, and saves that or doesn't."""
        tab = await Browser(self.world, self.random.choice(self.disks)).open()
        tab.type(self.new_word(), self.edge(tab.text()))
        self.others.append(tab)
        if self.random.random() < 0.5:
            _ = tab.capture()

    async def lose_the_queue(self) -> None:
        """A browser drops what waited to be saved, and is typed in again."""
        tab = self.random.choice(self.tabs)
        _ = tab.capture()
        for dropped in tab.disk.queue:
            _ = self.world.sent.pop(dropped.transaction, None)  # it may never have arrived
        tab.disk.queue.clear()
        self.type_in(tab)

    # -- programs --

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
        self.aborts.next = self.random.choice([None, None, None, None, "shown", "commit"])
        if self.aborts.next == "shown":
            # The host is killed once it has stored the write, before anybody got it.
            self.aborts.next, self.host.dies_before_showing = None, True
        try:
            said = "".join(lines)
            self.world.sent[await self.world.write(said, over=version)] = said
        except Aborted:
            self.alive.discard(word)
        finally:
            self.aborts.next = None

    async def write_before_the_host_can_merge(self) -> None:
        """A program writes, the host can't ask what that changes, and
        somebody saves meanwhile: the host stores what they brought with the
        write still waiting."""
        merges, self.host.merges = self.host.merges, False
        try:
            await self.write()
            tab = self.random.choice(self.tabs)
            self.type_in(tab)
            _ = await self.save_in(tab)
        finally:
            self.host.merges = merges

    async def begin_again(self) -> None:
        """The file is a picture for a moment, and then text once more."""
        document, text = await self.world.document(), await self.world.text()
        await _write_bytes(self.world)
        version = await self.world.content_version()
        again = Write(transaction=mint(), id=self.world.entry, content_version=version, content=TextBody(content=text))
        assert isinstance(await self.world.submit(again), Acknowledgment)
        self.over.add(document)

    # -- the host, and the backend --

    async def host_stores(self) -> None:
        """...while people type, or once they don't."""
        for room in [] if self.host.is_away else list(self.host.rooms):
            self.aborts.next = self.random.choice([None, None, "commit"])
            try:
                _ = await self.host.store(room, quiet=self.random.random() < 0.5)
            except Aborted:
                pass
            finally:
                self.aborts.next = None
        await self.world.tell()

    async def host_stores_late(self) -> None:
        """What it sent arrives after what it sent next."""
        late, self.late = self.late, None
        if late is not None:
            _ = await self.host.ask("PUT", late[0], json=late[1])
            await self.world.tell()
        elif not self.host.is_away:
            for room in self.host.rooms:
                self.late = self.host.say(room, quiet=True)

    async def host_dies_with_a_write_on_its_way(self) -> None:
        """A program writes. The host makes that of the document and is killed
        as it sends the store that has it. Another host loads the document,
        with the write still waiting, and only then does the store arrive. It
        changes nothing: taken, the write would be let go with a state that the
        second host never had, which makes the write again or stores over it."""
        host = self.host
        if host.is_away or not host.acts or not host.merges:
            return
        host.dies_with_a_write_on_its_way = True
        try:
            await self.write()
        finally:
            host.dies_with_a_write_on_its_way = False
        late, host.on_its_way = host.on_its_way, None
        if late is None:
            return  # it had no write to make: the file has no document, or the write was refused
        host.merges = False  # the second one has it noted, and has not made it yet
        try:
            _ = await host.load(await self.world.room())
            before = await self.all_that_a_store_may_change()
            answer = await host.ask("PUT", late[0], json=late[1])
            assert await self.all_that_a_store_may_change() == before, (
                f"a host that died changed something after another had loaded the document ({answer.status_code})"
            )
            assert answer.status_code in (404, 409, 412), answer.text
        finally:
            host.merges = True
        await self.world.tell()

    async def somebody_sends_under_another_s_id(self) -> None:
        """A classmate sends something under the id of somebody's save: one
        that is the file's, one that was kept beside it, or one that is still
        on its way, which they know from a snapshot that names it. Whatever is
        answered, nothing that the id's author has under it reads otherwise,
        and what the classmate sent is theirs: applied, or kept under them."""
        world = self.world
        ids = [*world.sent, *(save.transaction for tab in self.tabs for save in tab.disk.queue)]
        if not ids:
            return
        if self.classmate is None:
            async with db.session() as session:
                somebody = User(email=f"classmate-{mint().hex}@example.edu")
                session.add(somebody)
                await session.commit()
                self.classmate = somebody.id
        version = self.random.choice(ids)
        before = await self.all_that_is_its_author_s()
        document, (head, text) = await world.find_document(), await world.read()
        kinds = ["a draft", "a write that is behind", *(["a save"] if document is not None else [])]
        if before[0].get(version) is not None and document is not None and not self.host.is_away:
            kinds.append("a write that is right")  # which changes no word, and may be applied
        kind = self.random.choice(kinds)
        said = text if kind == "a write that is right" else f"not theirs {self.number}\n"
        request: Save | Write
        if kind == "a save":
            assert document is not None
            request = Save(transaction=version, id=world.entry, document=document, content_version=mint(), content=said, update="AAA=")
        else:
            request = Write(
                transaction=version,
                id=world.entry,
                content_version=head if kind == "a write that is right" else mint(),
                content=TextBody(content=said),
                draft=kind == "a draft",
            )
        sent = world.sent.get(version)
        _ = await world.submit(request, user=self.classmate, writable=self.random.random() < 0.7)
        if sent is None:
            _ = world.sent.pop(version, None)  # `submit` notes a save as its author's: this one is not
        else:
            world.sent[version] = sent
        after = await self.all_that_is_its_author_s()
        assert after[:2] == before[:2], f"{kind} under somebody else's id changed what it reads as to them"
        # A save has the host come, which may store what people typed meanwhile: not what was sent here.
        assert "not theirs" not in after[2], f"{kind} under somebody else's id is in the file"
        async with db.session() as session:
            applied = await session.get(TextContent, version)
            if applied is not None and applied.user_id == self.classmate:
                return
            rows = await session.exec(
                select(RefusedText).where(
                    col(RefusedText.transaction) == version, col(RefusedText.user_id) == self.classmate
                )
            )
            texts = [await refusals.text_of(session, world.backend.schema.text, row) for row in rows]
        assert said in texts, f"{kind} under somebody else's id is kept nowhere for whoever sent it"

    async def all_that_is_its_author_s(self) -> tuple[dict[UUID, str | None], list[tuple[UUID, str]], str]:
        """What each save reads back as to its author, by its id; all that is
        kept beside the file for them; and what the file says."""
        world, reads = self.world, dict[UUID, str | None]()
        for version in world.sent:
            try:
                reads[version] = await world.read_version(version)
            except AssertionError:
                reads[version] = None  # it isn't here yet
        async with db.session() as session:
            rows = await session.exec(
                select(RefusedText)
                .where(col(RefusedText.entry_id) == world.entry, col(RefusedText.user_id) == world.user)
                .order_by(col(RefusedText.timestamp), col(RefusedText.id))
            )
            beside = [(row.transaction, await refusals.text_of(session, world.backend.schema.text, row)) for row in rows]
        return reads, beside, await world.text()

    async def all_that_a_store_may_change(self) -> tuple[Any, ...]:
        async with db.session() as session:
            row = await session.get(FileDocument, self.world.entry)
            waiting = await session.exec(
                select(DocumentUpdate.key)
                .where(col(DocumentUpdate.entry_id) == self.world.entry)
                .order_by(col(DocumentUpdate.id))
            )
            held = None if row is None else (row.name, row.state, row.revision, row.owed_since, row.loader)
            return held, waiting.all(), await self.world.read()

    async def host_goes_or_comes(self) -> None:
        self.host.is_away = not self.host.is_away

    async def host_starts_again(self) -> None:
        self.host.restart()

    async def host_can_merge_or_not(self) -> None:
        """What a program wrote waits meanwhile, and all else goes on."""
        self.host.merges = not self.host.merges

    async def host_does_as_told_or_not(self) -> None:
        self.host.acts = not self.host.acts

    async def host_is_typed_in_or_not(self) -> None:
        """What it stores when it is told to come isn't quiet meanwhile."""
        self.host.is_typed_in = not self.host.is_typed_in

    async def host_fails_to_ask(self) -> None:
        """The next time it is told to come, it can't reach the backend."""
        self.host.fails_to_ask = True

    async def save_unheard(self) -> None:
        """A page that has lost the host is typed in and saves, and the host is
        not told: what it brought waits, and the host may store before it
        comes for that."""
        tab = self.random.choice(self.tabs)
        tab.leave()
        self.type_in(tab)
        acts, self.host.acts = self.host.acts, False
        try:
            _ = await self.save_in(tab)
        finally:
            self.host.acts = acts

    async def save_nothing_new_unheard(self) -> None:
        """A page that has sent the host everything saves what it shows, and
        the host is not told: nothing waits for it, and the file may say less
        than the document now."""
        tab = self.random.choice(self.tabs)
        if not tab.is_live or self.host.is_away:
            return
        tab.sync()
        save = Save(
            transaction=mint(),
            id=self.world.entry,
            document=tab.document,
            content_version=tab.since,
            content=tab.text(),
            update="AAA=",
        )
        acts, self.host.acts = self.host.acts, False
        try:
            _ = await self.world.submit(save)
        finally:
            self.host.acts = acts

    async def delete_and_bring_back_unheard(self) -> None:
        """The file is deleted, the host stores what was typed in it, and it
        comes back without the host being told."""
        async with db.session() as session:
            node = await self.world.backend.schema.tree.node(session, self.world.workspace, self.world.entry)
        assert node is not None and node.content_version is not None
        seen = SeenVersions(
            name_version=node.name_version,
            parent_version=node.parent_version,
            deleted_version=node.deleted_version,
            content_version=node.content_version,
        )
        acts, self.host.acts = self.host.acts, False
        try:
            gone = Delete(transaction=mint(), id=self.world.entry, seen_versions=seen)
            assert isinstance(await self.world.submit(gone), Acknowledgment)
            for room in [] if self.host.is_away else list(self.host.rooms):
                _ = await self.host.store(room)
            back = Undelete(transaction=mint(), id=self.world.entry)
            assert isinstance(await self.world.submit(back), Acknowledgment)
        finally:
            self.host.acts = acts
        await self.world.tell()

    async def host_asks_what_waits(self) -> None:
        if not self.host.is_away:
            await self.host.sweep()
            await self.world.tell()

    async def restart(self) -> None:
        self.world.restart_backend()

    # -- the end --

    async def settle_down(self) -> None:
        self.host.is_away, self.host.merges, self.host.dies_before_showing = False, True, False
        self.host.is_typed_in = self.host.fails_to_ask = False
        # It is told nothing from here on, and nothing it has open is stored by
        # itself: all that it does is ask what it owes, and come for that.
        self.host.acts = False
        # WHAT THE HOST OWES IS STORED. Whatever was lost on the way to it, and
        # whenever it died: once it has asked and come, the file says what is
        # stored of its document, before any page saves again.
        await self.host.sweep()
        await self.world.tell()
        assert await self.world.stored() == documents.line_feeds(await self.world.text()), (
            "the host asked what it owes, and the file doesn't say what is stored of its document"
        )
        self.others += self.tabs
        self.tabs = [await Browser(self.world, disk).open() for disk in self.disks]
        for _ in range(2):
            for tab in self.tabs:
                await tab.save()
                tab.sync()
            await self.host.sweep()
            await self.world.tell()
        text = await self.world.text()
        for tab in [*self.tabs, *self.others]:
            was_live = tab.is_live
            tab.sync()
            if was_live and not tab.is_live:
                await tab.join()  # the host was started again since, which its connection notices
            await tab.follow()
        assert await self.world.stored() == text, "what is stored of the document isn't what the file says"
        assert await self.world.room_text() == text, "the room isn't what the file says"
        for tab in [*self.tabs, *self.others]:
            if tab.writable or not await self.has_what_the_host_took_with_it(tab, text):
                assert tab.text() == text, "a browser isn't what the file says"
        await self.world.check_what_was_sent()
        found = WORD.findall(text)
        assert not (lost := self.alive - {*found} - self.torn(text) - await self.kept()), f"lost: {lost}"
        assert len({*found}) == len(found), f"said twice: {found}"
        # A deletion nobody had saved goes with the document it was made in.
        if not self.begins_again:
            assert not (back := self.gone & {*found}), f"back: {back}"

    async def has_what_the_host_took_with_it(self, reader: Browser, text: str) -> bool:
        """THE ONE EXCEPTION. A host that is killed may have passed something on
        that it had not stored. Everybody who may write brings such a thing back, and somebody who
        may only read can't: it stays on their screen alone.

        Theirs may differ from the file by that and by nothing else. The proper
        fix is that a reader's document begins anew when they join again. Then
        this goes."""
        name = await self.world.document()
        now = self.host.rooms[await self.world.room()].doc.get_update()
        with_it = open_document(now, *self.host.took.get(name, []))
        if text_of(with_it) == text:
            return False
        said = text_of(with_it)
        with_it.apply_update(reader.doc.get_update())
        return text_of(with_it) == said


class _Aborts:
    next: str | None = None
    """Where the next request fails: at the "commit"."""


@pytest.fixture
async def run_history(
    test_session: TestSession,
    test_student: TestStudent,
    test_workspace: TestWorkspace,
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[..., Awaitable[None]]:
    aborts = _Aborts()
    commit = service.Submission.commit

    def takes(where: str) -> bool:
        if aborts.next != where:
            return False
        aborts.next = None
        return True

    async def commit_or_abort(self: service.Submission) -> None:
        if takes("commit"):
            raise Aborted
        await commit(self)

    monkeypatch.setattr(service.Submission, "commit", commit_or_abort)
    # Whatever the host owes, it is told of the moment it asks.
    monkeypatch.setattr(internal_documents, "MISSED", timedelta(days=-1))

    async def run(seed: int, *, begins_again: bool = False) -> None:
        STAND_IN.reset()
        async for world in make_world(test_session, test_student, test_workspace):
            history = _History(world, seed, aborts, begins_again=begins_again)
            try:
                await history.run()
            except AssertionError as failure:
                raise AssertionError(f"seed {seed}: {failure}\n{' '.join(history.did)}") from failure

    return run


@pytest.mark.parametrize("first", range(FIRST, LAST + 1, 4))
async def test_whatever_goes_wrong_every_word_is_there_once_and_every_screen_is_kept(
    run_history: Callable[..., Awaitable[None]], first: int
) -> None:
    for seed in range(first, min(first + 4, LAST + 1)):
        await run_history(seed)


async def test_a_document_that_ends_takes_nothing_with_it(run_history: Callable[..., Awaitable[None]]) -> None:
    """...while all the rest goes wrong. What was typed in the last one is in
    its author's history once it was saved, and until then where it was typed."""
    for seed in range(FIRST, LAST + 1):
        await run_history(seed, begins_again=True)


def _forget_what_was_typed_when_a_program_writes(patch: pytest.MonkeyPatch) -> None:
    """The program's whole text, instead of the change it made."""

    def replaced(live: str, change: Any) -> Any:
        return merge(live, Change(before=live, after=change.after))

    merge = service.merge
    patch.setattr(service, "merge", replaced)


def _owe_the_host_nothing(patch: pytest.MonkeyPatch) -> None:
    """As it was: the host is told once, and nothing says so if it never heard."""

    async def nothing(*_: Any, **__: Any) -> None: ...

    patch.setattr(documents, "owe", nothing)


def _keep_nothing_browsers_bring(patch: pytest.MonkeyPatch) -> None:
    """Only the text of each save, and the host is sure to have the rest."""

    async def nothing(*_: Any) -> None: ...

    patch.setattr(documents, "hand_in", nothing)


def _let_go_of_what_the_host_has_not_got(patch: pytest.MonkeyPatch) -> None:
    store = documents.store

    async def store_and_forget(*given: Any, **named: Any) -> bool:
        stored = await store(*given, **named)
        if stored:
            await given[0].exec(
                delete(DocumentUpdate).where(
                    col(DocumentUpdate.entry_id) == given[1], col(DocumentUpdate.kind) == Waiting.UPDATE
                )
            )
        return stored

    patch.setattr(documents, "store", store_and_forget)


def _let_a_write_go_with_what_browsers_brought(patch: pytest.MonkeyPatch) -> None:
    """How far the host has come with what browsers brought says nothing of a
    write, which has an older id and may not be in the document yet."""
    store = documents.store

    async def store_and_let_go(session: Any, entry: Any, **named: Any) -> bool:
        absorbed = [*named.get("absorbed", ())]
        newest = (
            await session.exec(select(func.max(col(DocumentUpdate.id))).where(col(DocumentUpdate.key).in_(absorbed)))
        ).one()
        stored = await store(session, entry, **named)
        if stored and newest is not None:
            await session.exec(
                delete(DocumentUpdate).where(col(DocumentUpdate.entry_id) == entry, col(DocumentUpdate.id) <= newest)
            )
        return stored

    patch.setattr(documents, "store", store_and_let_go)


def _keep_nothing_that_is_out_of_date(patch: pytest.MonkeyPatch) -> None:
    async def only_say_so(submission: Any, request: Any, _: str) -> Any:
        return service.Outcome(Acknowledgment(draft=True))

    patch.setattr(service, "_keep_beside", only_say_so)


def _store_what_the_document_says_of_a_save(patch: pytest.MonkeyPatch) -> None:
    """As every version of this app before did: the author's change, among
    what others typed that the author hadn't seen."""
    apply = service._APPLICATION[Operation.SAVE]  # pyright: ignore[reportPrivateUsage]

    async def apply_to_the_newest(submission: Any, request: Any) -> Any:
        node = await submission.node(request.id)
        text = await submission.text.at(submission.session, request.id, node.content_position)
        if request.content_version != node.content_version:
            unseen = [word for word in WORD.findall(text) if word not in request.content]
            request = request.model_copy(update={"content": request.content + "".join(unseen)})
        return await apply(submission, request)

    patch.setitem(service._APPLICATION, Operation.SAVE, apply_to_the_newest)  # pyright: ignore[reportPrivateUsage]


def _tell_nobody_what_was_written(patch: pytest.MonkeyPatch) -> None:
    """Only that something was."""

    async def none(*_: Any) -> dict[UUID, UUID]:
        return {}

    patch.setattr(stream.Stream, "_find_documents", none)


def _take_saves_of_another_document(patch: pytest.MonkeyPatch) -> None:
    """Its text is refused, and its characters go in with the rest."""

    async def decline_and_take(submission: Any, request: Any, why: Any) -> Any:
        name = await documents.find_name(submission.session, request.id)
        if why == Refusal.OTHER_DOCUMENT and name is not None:
            update = b64decode(request.update)
            await documents.hand_in(submission.session, request.id, name, update, submission.user)
        return await decline(submission, request, why)

    decline = service.decline
    patch.setattr(service, "decline", decline_and_take)


NOTICED_WITHIN = int(os.environ.get("PROTOCOL_NOTICES", "40"))
"""How many histories each break gets to be noticed in."""

def _read_back_whatever_anybody_kept_under_an_id(patch: pytest.MonkeyPatch) -> None:
    """The oldest row under it, whoever sent that."""

    async def of_anybody(session: Any, table: Any, workspace: UUID, transactions: Any, user: UUID | None) -> Any:
        rows = await session.exec(
            select(table)
            .where(col(table.workspace_id) == workspace, col(table.transaction).in_(transactions))
            .order_by(col(table.timestamp), col(table.id))
        )
        oldest: dict[tuple[UUID, UUID], Any] = {}
        for row in rows:
            oldest.setdefault((row.transaction, row.entry_id), row)
        return oldest

    patch.setattr(refusals, "find_kept", of_anybody)


def _take_a_store_from_any_host(patch: pytest.MonkeyPatch) -> None:
    """Also from one that died, after another has loaded the document."""

    async def whoever(*_: Any) -> bool:
        return True

    patch.setattr(documents, "is_loaded_by", whoever)


BREAKS: list[Callable[[pytest.MonkeyPatch], None]] = [
    _read_back_whatever_anybody_kept_under_an_id,
    _take_a_store_from_any_host,
    _owe_the_host_nothing,
    _forget_what_was_typed_when_a_program_writes,
    _keep_nothing_browsers_bring,
    _let_go_of_what_the_host_has_not_got,
    _let_a_write_go_with_what_browsers_brought,
    _keep_nothing_that_is_out_of_date,
    _store_what_the_document_says_of_a_save,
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
    with pytest.raises(AssertionError) as noticed:
        for seed in range(NOTICED_WITHIN):
            await run_history(seed, begins_again=broken is _take_saves_of_another_document)
    print(noticed.value)
