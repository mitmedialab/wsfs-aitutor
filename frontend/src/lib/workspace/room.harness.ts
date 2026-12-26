/**
 * What `room.svelte.ts`'s, `rooms.ts`'s and `room-store.ts`'s tests call: an
 * afternoon each, spent in `world.harness.ts`, and what the file, the room and
 * the pages say after it. Imported by them as types only.
 */
import { vi } from "vitest";
import * as Y from "yjs";
import { toBase64 } from "../wsfs/bytes";
import type { Transport } from "../wsfs";
import { NOT_AN_UPDATE } from "../wsfs/contract";
import { listStashed } from "../wsfs/stash";
import { Room } from "./room.svelte";
import { createMachine, createWorld, pass, type Page } from "./world.harness";

const settledIn = async <T>(promise: Promise<T>): Promise<T | "still waiting"> =>
  Promise.race([promise, new Promise<"still waiting">((resolve) => setImmediate(resolve, "still waiting"))]);
const outcomeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (reason: Error) => reason.message,
  );

// ── the file, with or without a room ─────────────────────────────────────────

/**
 * Two people open a file and type while the service is away, and a third may
 * only read. What everybody's page says before the service is back, whether the
 * next save has only what was typed on that page, and what the room says after.
 */
export const workWithNoService = async ({ mostUpdate = Infinity }: { mostUpdate?: number }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  server.limits.mostUpdate = mostUpdate;
  service.away(true);
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" }), await openPage(undefined, { by: "teacher", readonly: true })];
  for (const page of pages) await page.open();
  pages[0]!.type("mine\n");
  await pass(1_000);
  pages[1]!.type("theirs\n");
  await pass(1_000);
  server.store("f", `${file()}written\n`);
  await pass(1_000);
  const meanwhile = pages.map((page) => page.says());
  const save = vi.spyOn(pages[0]!.workspace, "save");
  const { doc } = pages[0]!.room()!;
  pages[0]!.type("last\n");
  const authors = Y.decodeUpdate(save.mock.calls[0]![2]).structs.map(({ id }) => id.client);
  service.away(false);
  await pass(5_000);
  return { file: file(), meanwhile, isOnlyItsOwn: authors.every((author) => author === doc.clientID), room: service.says("E-f"), versions: server.versions("f").length };
};

/** A file whose lines end in "\r\n" is open for a while, then typed in. `asked` is how often its document was asked for. */
export const openAFileFromWindows = async () => {
  const { server, file, openPage } = createWorld({ f: "a\r\nb\r\n" });
  const page = await openPage();
  const look = () => ({ page: page.says(), file: file(), versions: server.versions("f").length, unsaved: page.room()!.unsavedSince() !== undefined });
  const ask = vi.spyOn(page.workspace, "openDocument");
  await page.open();
  await pass(60_000);
  const opened = { ...look(), asked: ask.mock.calls.length };
  page.type("c\n");
  await pass(10_000);
  return { opened, typed: look() };
};

/**
 * Somebody who may only read opens a file whose room the service brought back
 * as it was before the last line, with nobody else there. Then a program writes.
 */
export const readAlone = async () => {
  const { server, service, openPage } = createWorld({ f: "a\n" });
  const author = await openPage();
  await author.open();
  await pass(500);
  const old = Y.encodeStateAsUpdate(service.room("E-f"));
  author.type("typed\n");
  await pass(2_000);
  author.kill();
  service.goBack("E-f", old);
  const reader = await openPage(undefined, { by: "teacher", readonly: true });
  await reader.open();
  const opened = reader.says();
  server.store("f", "a\ntyped\nwritten\n");
  await pass(2_000);
  return { opened, room: service.says("E-f"), then: reader.says(), unsaved: reader.room()!.unsavedSince() !== undefined };
};

/**
 * A line typed on a page that died before it was saved. The file is opened again
 * on this machine, in two tabs whose connection has just gone, and typed in; a
 * program writes it meanwhile; and then the connection is back.
 */
export const openOnThisMachinesCopy = async () => {
  const { server, service, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  await page.open();
  await pass(1_000);
  service.away(true);
  page.type("typed before\n", { isSaved: false });
  page.kill();
  const tabs = [await openPage(machine), await openPage(machine)];
  backendAway(true, tabs);
  for (const tab of tabs) await tab.open();
  const opened = tabs.map((tab) => tab.says());
  tabs[0]!.type("and more\n");
  server.store("f", "a\nwritten\n");
  await pass(10_000);
  backendAway(false, tabs);
  service.away(false);
  await pass(60_000);
  return { opened, file: file().split("\n").sort().join(" ").trim(), isEverybodyTold: tabs.every((tab) => tab.says() === file()) && service.says("E-f") === file() };
};

/**
 * Which files can be typed in before the backend has said anything: one that was
 * open on this machine before, as it still is, or written since; one that never
 * was; and one just made. What is typed in the last goes to the backend once it
 * is back.
 */
export const openAtOnce = async () => {
  const { server, openPage, backendAway } = createWorld({ same: "a\n", written: "a\n", never: "a\n" });
  const machine = createMachine();
  const before = await openPage(machine);
  for (const name of ["same", "written"]) await before.open(name);
  before.kill();
  server.store("written", "a\nwritten\n");
  const page = await openPage(machine);
  for (const name of ["same", "written", "never"]) await page.workspace.read(name);
  backendAway(true, [page]);
  const made = page.workspace.create("made", "");
  made.settled.catch(() => undefined);
  await pass(250);
  const entries = { same: "E-same", written: "E-written", never: "E-never", made: made.entry };
  for (const entry of Object.values(entries)) void page.rooms.open(entry);
  await pass(250);
  const isOpen = Object.entries(entries).filter(([, entry]) => page.rooms.get(entry)?.ready).map(([name]) => name);
  const room = page.rooms.get(made.entry)!;
  room.text.insert(0, "typed\n");
  room.send().settled.catch(() => undefined);
  await pass(5_000);
  backendAway(false, [page]);
  await pass(60_000);
  return { isOpen, made: server.text("made"), isSaved: room.unsavedSince() === undefined };
};

/**
 * A program writes bytes over a file that is open, or that was closed with
 * something unsaved in this machine's copy. `isBusy`: the server turns single
 * saves away for the first half minute.
 */
export const becomeBytes = async ({ isBusy = false, readonly = false }: { isBusy?: boolean; readonly?: boolean }) => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const page = await openPage(undefined, { readonly });
  const room = (await page.open())!;
  if (!readonly) page.type("typed\n", { isSaved: false });
  page.client.way.takesSaves = !isBusy;
  server.storeBytes("f", "image/png");
  await pass(2_000);
  const became = room.replacement?.mime;
  await pass(28_000);
  page.client.way.takesSaves = true;
  await pass(60_000);
  const opensAgain = await (await openPage()).open();
  return { became, kept: server.refused, opensAgain: opensAgain !== undefined };
};

// ── what is written around a room ────────────────────────────────────────────

/** This page puts an old version back while the file is open, on a slow connection. What the room says of it. */
export const restoreAVersion = async () => {
  const { server, service, file, openPage } = createWorld({ f: "first\n" });
  server.store("f", "second\n");
  const page = await openPage();
  await page.open();
  const { submit } = page.client.transport;
  page.client.transport.submit = async (...given) => (await new Promise((wake) => setTimeout(wake, 3_000)), submit(...given));
  void page.workspace.restore("E-f", "V-1-f");
  await pass(10_000);
  return { file: file(), room: service.says("E-f"), page: page.says() };
};

/**
 * An open file whose backend is out of reach for a while, though the service
 * is not, and to which nothing happens after. Just before, this page typed;
 * or, `fromOutside`, a program wrote the file.
 */
export const outlastAnOutage = async ({ seconds, fromOutside = false }: { seconds: number; fromOutside?: boolean }) => {
  const { server, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  backendAway(true, [page]);
  if (fromOutside) server.store("f", "a\nwritten\n");
  else page.type("typed\n");
  await pass(seconds * 1_000);
  backendAway(false, [page]);
  await pass(60_000);
  return { file: file(), page: page.says(), unsaved: page.room()!.unsavedSince() !== undefined };
};

const slowDown = (transport: Transport, name: "content" | "openDocument" | "submit", ms: number) => {
  const now = transport[name] as (...given: unknown[]) => Promise<unknown>;
  Object.assign(transport, { [name]: async (...given: unknown[]) => (await new Promise((wake) => setTimeout(wake, ms)), now(...given)) });
};

/** A file that this machine has an old copy of is opened, and closed before the backend has answered. What it says right after, and how many versions that made. */
export const shutAgainAtOnce = async () => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const before = await openPage(machine);
  await before.open();
  before.kill();
  server.store("f", "a\nwritten since\n");
  const page = await openPage(machine);
  await page.workspace.read("f");
  slowDown(page.client.transport, "openDocument", 1_000);
  slowDown(page.client.transport, "submit", 1_000);
  void page.rooms.open("E-f");
  await pass(250);
  await page.rooms.close("E-f");
  await pass(250);
  const shown = await page.workspace.read("f");
  await pass(10_000);
  return { shown: shown?.kind === "text" ? shown.text : shown?.kind, versions: server.versions("f").length };
};

/** A classmate saves ten times in five seconds while this page has the file open. How often it asks for the whole text, and whether it knows it. */
export const watchAClassmate = async () => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const [mine, theirs] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  await pass(5_000);
  const ask = vi.spyOn(mine.client.transport, "content");
  let isKnown = true;
  for (let n = 0; n < 10; n += 1) {
    theirs.type(`${n}\n`);
    await pass(500);
    const known = mine.workspace.readCached("f");
    isKnown &&= known?.kind === "text" && known.text === server.text("f");
  }
  return { asked: ask.mock.calls.length, isKnown };
};

/** Ten people type ten thousand characters and nobody pauses, or saves. Whether the page of somebody who watched is held up as they stop. */
export const watchManyType = async () => {
  const { service, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  const { doc } = (await page.open())!;
  const shared = service.room("E-f");
  const others = Array.from({ length: 10 }, () => {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(doc));
    return other;
  });
  for (let n = 0; n < 10_000; n += 1) {
    const other = others[n % 10]!;
    const before = Y.encodeStateVector(other);
    const text = other.getText("content");
    text.insert(text.length, "x");
    Y.applyUpdate(shared, Y.encodeStateAsUpdate(other, before));
    if (n % 200 === 199) await pass(250);
  }
  const stoppedAt = performance.now();
  await pass(10_000);
  return { isHeldUp: performance.now() - stoppedAt > 700, file: (await page.workspace.read("f") as { text: string }).text.length };
};

// ── who saves what ───────────────────────────────────────────────────────────

/** Typed while the service is away and the backend is not: the file, seconds later; and the room, once it is back. */
export const typeWhileTheServiceIsAway = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  service.away(true);
  page.type("typed\n");
  await pass(2_000);
  const meanwhile = file();
  server.store("f", `${file()}written\n`);
  await pass(5_000);
  service.away(false);
  await pass(60_000);
  return { meanwhile, file: file(), room: service.says("E-f"), page: page.says() };
};

/**
 * A classmate types and their page dies before it saves. What the file says in
 * a minute, with this page open, how many saves it took, and whether this page
 * said meanwhile that something is not saved.
 */
export const outliveAClassmate = async ({ readonly = false, isRefused = false }: { readonly?: boolean; isRefused?: boolean }) => {
  const { file, openPage } = createWorld({ f: "a\n" });
  const [mine, theirs] = [await openPage(undefined, { readonly }), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  let saves = 0;
  const { submit } = mine.client.transport;
  mine.client.transport.submit = async (...given) => {
    saves += 1;
    return isRefused ? { rejected: true, reason: "read-only" } : submit(...given);
  };
  await pass(10_000);
  theirs.type("typed\n", { isSaved: false });
  theirs.kill();
  await pass(250);
  const saidMeanwhile = mine.room()!.unsavedSince() !== undefined;
  await pass(120_000);
  const room = mine.room()!;
  return { file: file(), saves, saidMeanwhile, saidAtTheEnd: room.unsavedSince() !== undefined, isNotInTheFile: room.notInFileSince() !== undefined };
};

/**
 * Somebody whose access has ended types, or, `readonly`, a room holds what a
 * classmate typed and nobody saved. Whether the page asks the backend for the
 * document more than once a quarter of a minute, over ten.
 */
export const askWithNoEnd = async ({ readonly = false }: { readonly?: boolean }) => {
  const { openPage } = createWorld({ f: "a\n" });
  const [mine, theirs] = [await openPage(undefined, { readonly }), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  const { submit } = mine.client.transport;
  mine.client.transport.submit = async (...given) => (given[1].op === "save" ? { rejected: true, reason: "read-only" } : submit(...given));
  await pass(1_000);
  const ask = vi.spyOn(mine.client.transport, "openDocument");
  (readonly ? theirs : mine).type("typed\n", { isSaved: false });
  theirs.kill();
  await pass(600_000);
  return { isOften: ask.mock.calls.length > 40 };
};

/**
 * Somebody's own program puts a picture in the text and a map beside it, in a
 * room with two people in it. Then both type, and close the file. `isRefused`:
 * the server can't read any save it is in.
 */
export const typeBesideSomethingElse = async ({ isRefused = false }: { isRefused?: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" })];
  for (const page of pages) await page.open();
  for (const { client } of pages) {
    const { submit } = client.transport;
    client.transport.submit = async (...given) => (isRefused && given[1].op === "save" ? { rejected: true, reason: NOT_AN_UPDATE } : submit(...given));
  }
  const shared = service.room("E-f");
  shared.getText("content").insertEmbed(0, { image: "x" });
  shared.getMap("x").set("k", 1);
  await pass(10_000);
  pages[0]!.type("mine\n");
  await pass(20_000);
  pages[1]!.type("theirs\n");
  await pass(60_000);
  const rooms = pages.map((page) => page.room()!);
  const isAllText = rooms.every(({ text }) => text.length === text.toString().length);
  const unsaved = rooms.map((room) => room.unsavedSince() !== undefined);
  for (const page of pages) await page.rooms.close("E-f");
  await pass(5_000);
  return { file: file(), isAllText, unsaved, kept: server.refused.at(-1) };
};

/**
 * Three people have a file open, the last of whom may only read, and a backup
 * from before it was made is put back. `isApart`: the service is away, and the
 * two have each typed what the other hasn't seen, with no backend. Whichever of
 * them is first back makes the file. `wentAway`: how often somebody who may type
 * was told that the file is there no more, which closes its tab.
 */
export const loseTheFile = async ({ isApart = false, isEmpty = false }: { isApart?: boolean; isEmpty?: boolean }) => {
  const { server, service, openPage, backendAway } = createWorld({ f: isEmpty ? "" : "a\n", g: "g\n" });
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" }), await openPage(undefined, { by: "teacher", readonly: true })];
  for (const page of pages) await page.open();
  if (!isEmpty) pages[0]!.type("typed\n");
  await pass(5_000);
  let wentAway = 0;
  for (const { workspace } of pages.slice(0, 2)) workspace.watch((changes) => void (wentAway += changes.filter(({ kind }) => kind === "disappearance").length));
  service.away(isApart);
  backendAway(true, pages);
  server.lose("f");
  if (isApart) for (const page of pages.slice(0, 2)) page.type(`${page === pages[0] ? "mine" : "theirs"}\n`);
  await pass(5_000);
  backendAway(false, pages);
  await pass(30_000);
  service.away(false);
  pages[1]!.type("on\n");
  await pass(30_000);
  const file = server.text("f");
  const said = [...pages.map((page) => page.says()), service.says("E-f")];
  return {
    files: server.names(),
    file: file.replace(/mine|theirs/, "one's"),
    isEverywhere: said.every((text) => text === file),
    onlyInHistory: ["mine", "theirs"].filter((word) => !file.includes(word) && server.refused.some((text) => text?.includes(word))).length,
    told: pages.flatMap((page) => page.inHistory).length,
    wentAway,
    unsaved: pages.some((page) => page.room()?.unsavedSince() !== undefined),
  };
};

/** Whether the page says that something is unsaved, after each step. */
export const unsavedThrough = async (steps: ("type" | "save" | "be refused" | "a classmate saves it" | "wait")[]) => {
  const { openPage, server } = createWorld({ f: "a\n" });
  const page = await openPage();
  const room = (await page.open())!;
  const { submit } = page.client.transport;
  const said: boolean[] = [];
  for (const step of steps) {
    page.client.transport.submit = async (...given) => (step === "be refused" ? { rejected: true, reason: "read-only" } : submit(...given));
    if (step === "type") page.type("typed\n", { isSaved: false });
    else if (step === "save" || step === "be refused") void room.send();
    else if (step === "a classmate saves it") {
      const update = toBase64(Y.encodeStateAsUpdate(room.doc));
      void server.client("classmate").transport.submit("WS-1", { op: "save", transaction: "THEIRS", id: "E-f", document: room.document!, update, offset: 0 });
    }
    await pass(500);
    said.push(room.unsavedSince() !== undefined);
  }
  return said;
};

/**
 * The server lost what this page has and it doesn't know of: it was put back
 * to a copy of an hour ago. The next word is typed on top of what is missing.
 * `isCut`: the connection goes as that is sent, and nobody is told what became of it.
 */
export const typeAfterTheServerWentBack = async ({ isCut = false }: { isCut?: boolean }) => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  const before = Y.encodeStateAsUpdate(server.document("f"));
  page.type("typed\n");
  await pass(5_000);
  server.putBack("f", before);
  const { submit } = page.client.transport;
  if (isCut)
    page.client.transport.submit = async () => {
      page.client.transport.submit = submit;
      throw new Error("cut");
    };
  page.type("and more\n");
  await pass(60_000);
  return { file: file(), page: page.says() };
};

/**
 * Something is typed, and half a second later the page goes: while the text of
 * what a classmate just saved is on its way, or as the backend, which went back
 * to a backup, has refused a save for what it lacks, and says what it has at once
 * or not for a while. Whether the page said that something is unsaved, the file
 * soon after, and the file once it was opened again on this machine.
 */
export const leaveInTheMiddle = async (of: "a classmate's save" | "a refusal" | "a refusal, and silence") => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const [mine, theirs] = [await openPage(machine), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  await pass(5_000);
  const before = Y.encodeStateAsUpdate(server.document("f"));
  if (of !== "a classmate's save") {
    theirs.kill();
    mine.type("saved\n");
    await pass(5_000);
    if (of === "a refusal, and silence") slowDown(mine.client.transport, "openDocument", 10_000);
    server.putBack("f", before);
    mine.type("mine\n");
  } else {
    service.away(true);
    slowDown(mine.client.transport, "content", 1_000);
    theirs.type("theirs\n");
    await pass(750);
    mine.type("mine\n", { isSaved: false });
  }
  await pass(500);
  const said = mine.room()!.unsavedSince() !== undefined || mine.workspace.unansweredSince("E-f") !== undefined;
  mine.leave();
  await pass(5_000);
  const soon = file();
  await (await openPage(machine)).open();
  await pass(30_000);
  return { said, file: soon, then: file() };
};

// ── a file that has another document ─────────────────────────────────────────

/**
 * The backend makes another document of the file's text, as after damage, or
 * after a backup that has the file as it was before (`isOlder`), while a page
 * has the first one: open, `types` in it, and hears of the second as its save is
 * refused, or from a program that writes the file (`isWritten`). Or it was
 * `gone` with something unsaved, and is back, before the backend is or after.
 * The page, and what is typed in it then, the file, the room, what is in the
 * author's history, and how often they were told of that.
 */
export const goOnInAnotherDocument = async ({
  types = false,
  isWritten = false,
  isOlder = false,
  gone,
  readonly = false,
}: {
  types?: boolean;
  isWritten?: boolean;
  isOlder?: boolean;
  gone?: "and back before the backend" | "and back";
  readonly?: boolean;
}) => {
  const { server, service, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const machine = createMachine();
  let page = await openPage(machine, { readonly });
  let shown = await page.open();
  void shown!.next.then((next) => (shown = next));
  if (!readonly) page.type("b\n");
  await pass(5_000);
  if (gone !== undefined) {
    page.type("typed\n", { isSaved: false });
    page.kill();
  }
  server.makeAgain("f", isOlder ? "a\n" : undefined);
  if (gone !== undefined) {
    const isAway = gone === "and back before the backend";
    page = await openPage(machine);
    if (isAway) backendAway(true, [page]);
    shown = await page.open();
    void shown?.next.then((next) => (shown = next));
    if (isAway) {
      page.type("and offline\n");
      await pass(5_000);
      backendAway(false, [page]);
    }
  }
  if (types) page.type("typed\n");
  if (isWritten) server.store("f", `${file()}written\n`);
  await pass(60_000);
  const said = { page: shown!.text.toString(), file: file(), history: server.refused, told: page.inHistory.length };
  if (!readonly) page.type("on\n");
  await pass(60_000);
  // Somebody who may only read brings the new room nothing.
  const isTheSame = shown === page.room() && page.says() === file() && (readonly || service.says("E-f") === file());
  return { ...said, then: file(), isTheSame, isSaved: page.room()!.unsavedSince() === undefined };
};

/** Two tabs of one browser, and a classmate, have the file open as its backend makes another document of it; each types. */
export const allGoOnInAnotherDocument = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const pages = [await openPage(machine), await openPage(machine), await openPage(undefined, { by: "classmate" })];
  for (const page of pages) await page.open();
  server.makeAgain("f");
  for (const page of pages) page.type("typed\n", { isSaved: false });
  await pass(60_000);
  for (const [at, page] of pages.entries()) page.type(`${at}\n`);
  await pass(60_000);
  return {
    file: file().split("\n").sort().join(" ").trim(),
    isEverybodyTold: pages.every((page) => page.says() === file()) && service.says("E-f") === file(),
    isInHistory: server.refused.every((text) => text === "a\ntyped\ntyped\ntyped\n"),
    toldOf: pages.map((page) => page.inHistory.length),
  };
};

// ── a page that goes ─────────────────────────────────────────────────────────

/**
 * Something typed and saved, more typed, and the page is closed. What it asked
 * for as it went, and what the file says, then and after the next visit.
 * `isLost`: the request never got there.
 */
export const leaveAfterTyping = async ({ isLost = false, isAllSaved = false }: { isLost?: boolean; isAllSaved?: boolean }) => {
  const { file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  await page.open();
  page.type("saved\n");
  await pass(5_000);
  if (!isAllSaved) page.type("typed last\n", { isSaved: false });
  const asked: { keepalive: boolean; carries: string }[] = [];
  const { submit } = page.client.transport;
  page.client.transport.submit = async (...given) => {
    const [, request, options] = given;
    const { structs } = Y.decodeUpdate(Uint8Array.from(atob((request as unknown as { update: string }).update), (one) => one.charCodeAt(0)));
    const carries = structs.map((one) => ("content" in one && one.content instanceof Y.ContentString ? one.content.str : "?")).join("|");
    asked.push({ keepalive: options?.keepalive ?? false, carries });
    if (isLost) throw new Error("gone");
    return submit(...given);
  };
  page.leave();
  const notes = listStashed("WS-1").length;
  await pass(2_000);
  const then = file();
  const next = await openPage(createMachine()); // the note alone has it: this machine's copy of the document is lost
  await next.open();
  await pass(20_000);
  return { asked, notes, then, file: file(), page: next.says(), notesLeft: listStashed("WS-1").length };
};

// ── the register ─────────────────────────────────────────────────────────────

const holdTheDisk = (page: Page) => {
  let finish!: () => void;
  const written = new Promise<void>((resolve) => (finish = resolve));
  const { persist } = page.rooms;
  Object.assign(page.rooms, {
    persist: {
      ...persist,
      keep: (...given: Parameters<typeof persist.keep>) => {
        const { whenLoaded, stop } = persist.keep(...given);
        return { whenLoaded, stop: async () => (await written, stop()) };
      },
    },
  });
  return finish;
};

/** A file's tab is shut and the same file opened again while the first room is still flushing to disk. */
export const reopenWhileClosing = async () => {
  const { openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  const finishWriting = holdTheDisk(page);
  const first = await page.open();
  const closing = page.rooms.close("E-f");
  const second = await page.open();
  finishWriting();
  await closing;
  return {
    fresh: second !== undefined && second !== first,
    registered: page.rooms.get("E-f") === second,
  };
};

/** A file closed, or the whole workspace put away, while the backend has yet to answer for it. */
export const closeWhileOpening = async ({ everything }: { everything: boolean }) => {
  const { service, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  const { openDocument } = page.client.transport;
  page.client.transport.openDocument = async (...given) => (await new Promise((wake) => setTimeout(wake, 5_000)), openDocument(...given));
  const opening = page.rooms.open("E-f");
  await pass(1_000);
  await (everything ? page.rooms.dispose() : page.rooms.close("E-f"));
  await pass(60_000);
  return { isShown: (await opening) !== undefined, stillJoined: service.members() };
};

/** Two rooms put away together, one of whose copies cannot be flushed. */
export const disposeWithOneBrokenFlush = async () => {
  const { file, openPage } = createWorld({ e: "a\n", f: "a\n" });
  const page = await openPage();
  await page.open("e");
  await page.open("f");
  const broken = page.rooms.get("E-e")!;
  await (async () => {
    // As a store that is already closing does.
    const dispose = broken.dispose.bind(broken);
    broken.dispose = async () => (await dispose(), Promise.reject(new Error("store already closing")));
  })();
  page.type("typed\n", { isSaved: false });
  const outcome = await outcomeOf(page.rooms.dispose());
  await pass(1_000);
  return { outcome, file: file("f"), roomCount: page.rooms.byEntry.size };
};

/**
 * Typed and not saved, and the file is closed at once; the connection, if it
 * had gone, is back `minutes` later, and a program wrote the file meanwhile.
 * The file is not opened again.
 */
export const closeWithSomethingUnsaved = async ({ minutes }: { minutes: number }) => {
  const { server, service, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  if (minutes) backendAway(true, [page]);
  page.type("typed\n", { isSaved: false });
  await page.rooms.close("E-f");
  server.store("f", "a\nwritten\n");
  await pass(minutes * 60_000);
  if (minutes) backendAway(false, [page]);
  await pass(60_000);
  return { file: file().split("\n").sort().join(" ").trim(), stillJoined: service.members() };
};

/**
 * A file opened while the service is away, the backend with it at first, and
 * then both are back. And one that was closed during the outage.
 */
export const openThroughAnOutage = async () => {
  const { service, openPage, backendAway } = createWorld({ f: "a\n" });
  const [page, other] = [await openPage(), await openPage()];
  backendAway(true, [page, other]);
  service.away(true);
  const [opening, closed] = [page.rooms.open("E-f"), other.rooms.open("E-f")];
  await pass(20_000);
  await other.rooms.close("E-f");
  backendAway(false, [page, other]);
  await pass(40_000);
  service.away(false);
  await pass(40_000);
  const room = await settledIn(opening);
  return {
    opened: room !== "still waiting" && room !== undefined && room.text.toString(),
    closedMeanwhile: (await settledIn(closed)) !== undefined,
    joined: service.members(),
  };
};

/** A file whose room holds a line the file has not got, opened while the server answers no save. */
export const openWhileSavesFail = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  Y.applyUpdate(service.room("E-f"), Y.encodeStateAsUpdate(server.document("f")));
  service.room("E-f").getText("content").insert(0, "typed\n");
  page.client.way.takesSaves = false;
  const isOpen = (await page.open())?.ready;
  await pass(5_000);
  page.client.way.takesSaves = true;
  await pass(60_000);
  return { isOpen, file: file(), page: page.says() };
};

/**
 * A file opened whose room says something else: more, nothing any more, or, as
 * the service lost it, nothing yet. What the page, the file and the room say a
 * little later, and how many versions were made.
 */
export const openARoom = async ({ file, typed, takenOut, isLost }: { file: string; typed?: string; takenOut?: boolean; isLost?: boolean }) => {
  const world = createWorld({ f: file });
  const { service, server, openPage } = world;
  const page = await openPage();
  const room = service.room("E-f");
  if (!isLost) Y.applyUpdate(room, Y.encodeStateAsUpdate(server.document("f")));
  if (typed) room.getText("content").insert(file.length, typed);
  if (takenOut) room.getText("content").delete(0, file.length);
  await page.open();
  await pass(10_000);
  return { page: page.says(), file: world.file(), room: service.says("E-f"), versions: server.versions("f").length };
};

/** A program writes the file just as it is opened, once the backend has answered and before the room is joined. */
export const openBesideAProgram = async ({ typed = "" }: { typed?: string }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  if (typed) {
    Y.applyUpdate(service.room("E-f"), Y.encodeStateAsUpdate(server.document("f")));
    service.room("E-f").getText("content").insert(0, typed);
  }
  const { enter } = page.rooms;
  let isWritten = false;
  Object.assign(page.rooms, {
    enter: (...given: Parameters<typeof enter>) => {
      if (!isWritten) server.store("f", "a\nwritten\n");
      isWritten = true;
      return enter(...given);
    },
  });
  await page.open();
  await pass(20_000);
  return { file: file(), room: service.says("E-f"), page: page.says() };
};

/**
 * Lines typed with no connection, on a page that died of it. The next visit on
 * this machine opens the file.
 */
export const openAfterTypingOffline = async () => {
  const { server, service, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  await page.open();
  backendAway(true, [page]);
  service.away(true);
  page.type("typed offline\n");
  await pass(5_000);
  page.kill();
  server.store("f", "written\na\n");
  service.away(false);
  backendAway(false, []);
  const next = await openPage(machine);
  await next.open();
  await pass(20_000);
  return { file: file(), room: service.says("E-f"), page: next.says() };
};
