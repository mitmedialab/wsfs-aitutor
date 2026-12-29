/**
 * What `room.svelte.ts`'s, `rooms.ts`'s and `room-store.ts`'s tests call: an
 * afternoon each, spent in `world.harness.ts`, and what the file, the room and
 * the pages say after it. Imported by them as types only.
 */
import { vi } from "vitest";
import * as Y from "yjs";
import { fromBase64, toBase64 } from "../wsfs/bytes";
import type { Transport } from "../wsfs";
import type { Save } from "../wsfs/contract";
import { listStashed } from "../wsfs/stash";
import { Room } from "./room.svelte";
import { describe } from "./saved";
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
 * only read. A program writes it then, and one of the two types on. What
 * everybody's page says before the service is back, whether the last save has only
 * what was typed on that page, and what the document says after.
 */
export const workWithNoService = async () => {
  const { server, service, shared, file, openPage } = createWorld({ f: "a\n" });
  service.away(true);
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" }), await openPage(undefined, { by: "teacher", readonly: true })];
  for (const page of pages) await page.open();
  pages[0]!.type("mine\n");
  // A page that can't reach the service asks for the others' typing every few seconds.
  await pass(6_000);
  pages[1]!.type("theirs\n");
  await pass(6_000);
  server.store("f", `${file()}written\n`);
  await pass(6_000);
  const meanwhile = pages.map((page) => page.says());
  const save = vi.spyOn(pages[0]!.workspace, "save");
  const { doc } = pages[0]!.room()!;
  pages[0]!.type("last\n");
  const authors = Y.decodeUpdate(save.mock.calls[0]![1].update).structs.map(({ id }) => id.client);
  await pass(1_000);
  service.away(false);
  await pass(40_000);
  return {
    file: file(),
    meanwhile,
    isOnlyItsOwn: authors.every((author) => author === doc.clientID),
    document: shared(),
    isEverywhere: pages.every((page) => page.says() === file()),
    versions: server.versions("f"),
  };
};

/**
 * Two people type at once while the service is away, so neither had seen the
 * other's. What the file says at each version it is given in two minutes, by its
 * lines in the order of the alphabet, since they typed in the same place; and
 * whether the server has each save to the letter. Then the service is back.
 * Whose save is first is chance, so either is "a one".
 */
export const typeAtOnceWithNoService = async () => {
  const { server, service, saves, shared, file, openPage } = createWorld({ f: "a\n" });
  service.away(true);
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" })];
  for (const page of pages) await page.open();
  pages[0]!.type("mine\n");
  pages[1]!.type("theirs\n");
  await pass(120_000);
  const sort = (text: string) => text.split("\n").sort().join(" ").trim().replace(/^a (mine|theirs)$/, "a one");
  const versions = server.versions("f").map(sort);
  const isEverywhere = pages.every((page) => page.says() === file());
  const unsaved = pages.some((page) => page.room()!.unsavedSince() !== undefined);
  service.away(false);
  await pass(60_000);
  return {
    versions,
    isEverywhere,
    unsaved,
    isToTheLetter: [...saves].every(([transaction, { screen }]) => server.everHad.get(transaction) === screen),
    isSameOnceBack: shared() === file() && server.versions("f").length === versions.length,
  };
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
 * Somebody who may only read opens a file whose last line was typed while the
 * service was away, by somebody who has gone since. Then the service is back,
 * and half a minute later, by when it has looked for what it missed, a program
 * writes.
 */
export const readAlone = async () => {
  const { server, service, shared, openPage } = createWorld({ f: "a\n" });
  const author = await openPage();
  await author.open();
  service.away(true);
  author.type("typed\n");
  await pass(2_000);
  author.kill();
  const reader = await openPage(undefined, { by: "teacher", readonly: true });
  await reader.open();
  const opened = reader.says();
  service.away(false);
  await pass(35_000);
  const document = shared();
  server.store("f", "a\ntyped\nwritten\n");
  await pass(2_000);
  return { opened, document, then: reader.says(), unsaved: reader.room()!.unsavedSince() !== undefined };
};

/**
 * A line typed on a page that died before it was saved. The file is opened again
 * on this machine, in two tabs whose connection has just gone, and typed in; a
 * program writes it meanwhile; and then the connection is back.
 */
export const openOnThisMachinesCopy = async () => {
  const { server, service, shared, file, openPage, backendAway } = createWorld({ f: "a\n" });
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
  service.away(false);
  server.store("f", "a\nwritten\n");
  await pass(10_000);
  backendAway(false, tabs);
  await pass(60_000);
  return { opened, file: file().split("\n").sort().join(" ").trim(), isEverybodyTold: tabs.every((tab) => tab.says() === file()) && shared() === file() };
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
  const { server, shared, file, openPage } = createWorld({ f: "first\n" });
  server.store("f", "second\n");
  const page = await openPage();
  await page.open();
  const { submit } = page.client.transport;
  page.client.transport.submit = async (...given) => (await new Promise((wake) => setTimeout(wake, 3_000)), submit(...given));
  void page.workspace.restore("E-f", server.versionIds("f")[0]!);
  await pass(10_000);
  return { file: file(), document: shared(), page: page.says() };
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

/** A classmate saves ten times in five seconds while this page has the file open. How often it asks for the whole text, and whether it always knows it half a second later. */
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
  const { room, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  const { doc } = (await page.open())!;
  const shared = room();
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

// ── what is written whole over an open file ──────────────────────────────────

/** Text by its lines, in the order of the alphabet: people typed in the same place. */
export const linesOf = (text: string) => text.split("\n").sort().join(" ").trim();

/**
 * Two people type, a program writes the file as it is by then, and they type on.
 * `isAway`: the service is away for the first half minute. `diesAfter`: it is
 * killed so many ms after the write, and starts again at once. `isUnheard`: from a
 * moment after the write until then the backend doesn't hear it. Whether the write
 * still waited for it then, and in the end the file, whether everybody and the
 * document say the same, and whether the writer's text and each save are there to
 * the letter.
 */
export const writeWhileTwoType = async ({ isAway = false, diesAfter, isUnheard = false }: { isAway?: boolean; diesAfter?: number; isUnheard?: boolean }) => {
  const { server, service, saves, shared, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const pages = [await openPage(), await openPage(undefined, { by: "classmate" })];
  for (const page of pages) await page.open();
  await pass(3_000);
  service.away(isAway);
  pages[0]!.type("mine\n");
  pages[1]!.type("theirs\n");
  await pass(250);
  const written = `${file()}written\n`;
  server.store("f", written);
  pages[0]!.type("mine after\n", { at: 0 });
  // By then it has asked where the write goes, and is about to store it.
  if (isUnheard) await pass(230);
  if (isUnheard) backendAway(true, []);
  await pass(diesAfter ?? 100);
  const wasWaiting = server.writesWaiting("f") > 0;
  if (diesAfter !== undefined) service.kill();
  if (isUnheard) backendAway(false, []);
  pages[1]!.type("theirs after\n", { at: 0 });
  await pass(30_000);
  service.away(false);
  await pass(60_000);
  return {
    wasWaiting,
    file: linesOf(file()),
    isEverywhere: [shared(), ...pages.map((page) => page.says())].every((text) => text === file()),
    isToTheLetter: server.versions("f").includes(written) && [...saves].every(([one, { screen }]) => server.everHad.get(one) === screen),
  };
};

/** What the toolbar says of a page's file (`SyncState.svelte`), if it has been as it is now for long. */
export const labelOf = (page: Page) => {
  const room = page.room()!;
  const sinces = [page.workspace.unansweredSince("E-f"), room.unsavedSince()].filter((since) => since !== undefined);
  const facts = { unansweredSince: sinces.length === 0 ? undefined : Math.min(...sinces), isOpen: room.ready, isCaughtUp: room.isCaughtUp, notInFileSince: room.notInFileSince(), refusal: room.refusal(), isReadonly: room.rooms.readonly, replacedBy: undefined };
  return describe({ ...facts, cutOffSince: room.isLive ? undefined : 0 }, Date.now()).label;
};

/**
 * A program writes a setting while its file is open, and as soon as the page has
 * heard of that, it saves what was just typed below it. `isAway`: the service is,
 * for ten minutes. What the page and the toolbar say after five, how many saves
 * the page made by then and whether it asked for the file more than a few times a
 * minute, whether any version after the write has the old setting, and what the
 * file and the page say in the end.
 */
export const saveOverAWrite = async ({ isAway = false }: { isAway?: boolean }) => {
  const { server, service, saves, file, openPage } = createWorld({ f: "late: 1\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(isAway);
  const ask = vi.spyOn(page.client.transport, "openDocument");
  page.type("typed\n", { isSaved: false });
  server.store("f", "late: 2\n");
  const at = server.versions("f").length;
  await pass(50);
  page.room()!.send();
  await pass(300_000);
  const meanwhile = { page: page.says(), toolbar: labelOf(page), saves: saves.size, asksOften: ask.mock.calls.length > 25 };
  await pass(300_000);
  service.away(false);
  await pass(60_000);
  return { meanwhile, isPutBack: server.versions("f").slice(at).some((text) => text.includes("late: 1")), file: file(), page: page.says() };
};

/**
 * A page that can never reach the service, which others can, has a file open that
 * a program writes. `isTyping`: its person types a line right after. What the page
 * and the file say half a minute later.
 */
export const hearOfAWriteAlone = async ({ isTyping = false, readonly = false }: { isTyping?: boolean; readonly?: boolean }) => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const [page, other] = [await openPage(undefined, { readonly }), await openPage(undefined, { by: "classmate" })];
  Object.assign(page.rooms, { enter: () => ({ synced: false, hasAll: false, destroy: () => {} }) });
  await page.open();
  await other.open();
  server.store("f", "a\nwritten\n");
  if (isTyping) page.type("typed\n");
  // Not a minute: a stream that has said nothing for so long is opened again, and then it is told.
  await pass(30_000);
  return { file: linesOf(file()), page: linesOf(page.says()!), isSaved: page.room()!.unsavedSince() === undefined };
};

// ── who saves what ───────────────────────────────────────────────────────────

/**
 * Typed while the service is away and the backend is not: the file, seconds
 * later. Then the service is back, and before it has heard of that a program
 * writes the file.
 */
export const typeWhileTheServiceIsAway = async () => {
  const { server, service, shared, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  service.away(true);
  page.type("typed\n");
  await pass(2_000);
  const meanwhile = file();
  service.away(false);
  server.store("f", `${file()}written\n`);
  await pass(60_000);
  return { meanwhile, file: file(), document: shared(), page: page.says() };
};

/**
 * A classmate types and their page dies before it saves. `isKilled`: so does the
 * service, once this page has what they typed and before it told the backend,
 * and it stays away. What the file says two minutes later, with this page open,
 * how many saves this page made, and whether it said meanwhile that something is
 * not saved.
 */
export const outliveAClassmate = async ({ isKilled = false, readonly = false, isRefused = false }: { isKilled?: boolean; readonly?: boolean; isRefused?: boolean }) => {
  const { service, file, openPage } = createWorld({ f: "a\n" });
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
  await pass(250);
  theirs.kill();
  if (isKilled) {
    service.away(true);
    service.kill();
  }
  const saidMeanwhile = mine.room()!.unsavedSince() !== undefined;
  await pass(120_000);
  const room = mine.room()!;
  return { file: file(), saves, saidMeanwhile, saidAtTheEnd: room.unsavedSince() !== undefined, isNotInTheFile: room.notInFileSince() !== undefined };
};

/**
 * Somebody whose access has ended types, or, `readonly`, a page holds what a
 * classmate typed and nobody saved, and the service is killed before it told the
 * backend, and stays away. Whether the page asks the backend for anything more
 * than once a quarter of a minute, over ten.
 */
export const askWithNoEnd = async ({ readonly = false }: { readonly?: boolean }) => {
  const { service, openPage } = createWorld({ f: "a\n" });
  const [mine, theirs] = [await openPage(undefined, { readonly }), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  const { submit } = mine.client.transport;
  let saves = 0;
  mine.client.transport.submit = async (...given) => {
    if (given[1].op !== "save") return submit(...given);
    saves += 1;
    return { rejected: true, reason: "read-only" };
  };
  await pass(1_000);
  const ask = vi.spyOn(mine.client.transport, "openDocument");
  (readonly ? theirs : mine).type("typed\n", { isSaved: false });
  await pass(250);
  theirs.kill();
  service.away(true);
  service.kill();
  await pass(600_000);
  return { isOften: ask.mock.calls.length + saves > 40 };
};

/**
 * Three people have a file open, the last of whom may only read, and a backup
 * from before it was made is put back. `isApart`: the service is away, and the
 * two have each typed what the other hasn't seen, with no backend. Whichever of
 * them is first back makes the file. `wentAway`: how often somebody who may type
 * was told that the file is there no more, which closes its tab.
 */
export const loseTheFile = async ({ isApart = false, isEmpty = false }: { isApart?: boolean; isEmpty?: boolean }) => {
  const { server, service, shared, openPage, backendAway } = createWorld({ f: isEmpty ? "" : "a\n", g: "g\n" });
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
  const said = [...pages.map((page) => page.says()), shared()];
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

/** The service is away. Whether the page says that something is unsaved, after each step. */
export const unsavedThrough = async (steps: ("type" | "save" | "be refused" | "a classmate saves it" | "the service is back" | "wait" | "wait a minute")[]) => {
  const { openPage, server, service } = createWorld({ f: "a\n" });
  service.away(true);
  const page = await openPage();
  const room = (await page.open())!;
  const { submit } = page.client.transport;
  const said: boolean[] = [];
  for (const step of steps) {
    page.client.transport.submit = async (...given) => (step === "be refused" ? { rejected: true, reason: "read-only" } : submit(...given));
    if (step === "type") page.type("typed\n", { isSaved: false });
    else if (step === "save" || step === "be refused") void room.send();
    else if (step === "wait a minute") await pass(60_000);
    else if (step === "the service is back") {
      service.away(false);
      // The page tries again by itself, some seconds later.
      for (let n = 0; n < 200 && !room.isLive; n += 1) await pass(100);
    } else if (step === "a classmate saves it") {
      const update = toBase64(Y.encodeStateAsUpdate(room.doc));
      void server.client("classmate").transport.submit("WS-1", {
        op: "save", transaction: "THEIRS", id: "E-f", document: room.document!, content_version: server.versionIds("f")[0]!, content: room.text.toString(), update, offset: 0,
      });
    }
    await pass(500);
    said.push(room.unsavedSince() !== undefined);
  }
  return said;
};

/**
 * The server was put back to a copy of an hour ago, and lacks what this page
 * typed since. Nobody is told. The next word is typed on top of what is missing.
 * `isCut`: the connection goes as that is sent, and nobody is told what became
 * of it. `isAlone`: the service is away, so the page alone has what is missing.
 * What the file and the page say in a minute, and the document once the service
 * is back.
 */
export const typeAfterTheServerWentBack = async ({ isCut = false, isAlone = false }: { isCut?: boolean; isAlone?: boolean }) => {
  const { server, service, shared, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  service.away(isAlone);
  const putBack = server.backUp("f");
  page.type("typed\n");
  await pass(5_000);
  putBack();
  const { submit } = page.client.transport;
  if (isCut)
    page.client.transport.submit = async () => {
      page.client.transport.submit = submit;
      throw new Error("cut");
    };
  page.type("and more\n");
  await pass(60_000);
  const said = { file: file(), page: page.says(), unsaved: page.room()!.unsavedSince() !== undefined };
  service.away(false);
  await pass(20_000);
  return { ...said, document: shared() };
};

/**
 * With the service away, something is typed, and half a second later the page
 * goes: while what a classmate just saved is on its way, or as the backend, which
 * went back to a backup, has kept a save beside the file, and says what it has
 * at once or not for a while. Whether the page said that something is unsaved,
 * the file soon after, what the next page on this machine shows, and the file
 * once the service is back. Each by its lines, in the order of the alphabet: two
 * people typed in the same place.
 */
export const leaveInTheMiddle = async (of: "a classmate's save" | "a save beside the file" | "a save beside the file, and silence") => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const [mine, theirs] = [await openPage(machine), await openPage(undefined, { by: "classmate" })];
  await mine.open();
  await theirs.open();
  await pass(5_000);
  service.away(true);
  if (of !== "a classmate's save") {
    theirs.kill();
    const putBack = server.backUp("f");
    mine.type("saved\n");
    await pass(5_000);
    if (of === "a save beside the file, and silence") slowDown(mine.client.transport, "openDocument", 10_000);
    putBack();
    mine.type("mine\n");
  } else {
    slowDown(mine.client.transport, "openDocument", 2_000);
    theirs.type("theirs\n");
    await pass(750);
    mine.type("mine\n", { isSaved: false });
  }
  await pass(500);
  const said = mine.room()!.unsavedSince() !== undefined || mine.workspace.unansweredSince("E-f") !== undefined;
  mine.leave();
  await pass(5_000);
  const soon = file();
  const next = await openPage(machine);
  await next.open();
  await pass(30_000);
  const page = next.says()!;
  service.away(false);
  await pass(30_000);
  return { said, file: linesOf(soon), page: linesOf(page), then: linesOf(file()) };
};

// ── a file that has another document ─────────────────────────────────────────

/**
 * The backend makes another document of the file's text, as after damage, or
 * after a backup that has the file as it was before (`isOlder`), while a page
 * has the first one: open, `types` in it, and hears of the second as its save is
 * refused, or from a program that writes the file (`isWritten`). Or it was
 * `gone` with something unsaved, and is back, before the backend is or after.
 * The page, and what is typed in it then, the file, its document, what is in the
 * author's history and was never the file's, how often they were told of that,
 * and whether what the page said before is a version or in that history.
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
  const { server, shared, file, openPage, backendAway } = createWorld({ f: "a\n" });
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
  const before = shown!.text.toString();
  await pass(60_000);
  const isKept = [...server.versions("f"), ...server.refused].includes(before);
  const said = { page: shown!.text.toString(), file: file(), history: server.refused, told: page.inHistory.length, isKept };
  if (!readonly) page.type("on\n");
  await pass(60_000);
  // Somebody who may only read brings the new room nothing.
  const isTheSame = shown === page.room() && page.says() === file() && (readonly || shared() === file());
  return { ...said, then: file(), isTheSame, isSaved: page.room()!.unsavedSince() === undefined };
};

/** Two tabs of one browser, and a classmate, have the file open as its backend makes another document of it; each types. */
export const allGoOnInAnotherDocument = async () => {
  const { server, shared, file, openPage } = createWorld({ f: "a\n" });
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
    isEverybodyTold: pages.every((page) => page.says() === file()) && shared() === file(),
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
  const asked: { keepalive: boolean; says: string; carries: string }[] = [];
  const { submit } = page.client.transport;
  page.client.transport.submit = async (...given) => {
    const [, request, options] = given;
    const { content, update } = request as Save;
    const { structs } = Y.decodeUpdate(fromBase64(update));
    const carries = structs.map((one) => ("content" in one && one.content instanceof Y.ContentString ? one.content.str : "?")).join("|");
    asked.push({ keepalive: options?.keepalive ?? false, says: content, carries });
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
        const copy = persist.keep(...given);
        return { ...copy, stop: async () => (await written, copy.stop()) };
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

/** Somebody types a line in a file and goes. Its document can't begin on a page from then on, so whoever opens it has to be given it. */
const typeAndGo = async (openPage: ReturnType<typeof createWorld>["openPage"]) => {
  const page = await openPage(undefined, { by: "classmate" });
  await page.open();
  page.type("b\n");
  await pass(5_000);
  page.kill();
};

/** A file that others have typed in closed, or the whole workspace put away, while the backend has yet to answer for it. */
export const closeWhileOpening = async ({ everything }: { everything: boolean }) => {
  const { service, openPage } = createWorld({ f: "a\n" });
  await typeAndGo(openPage);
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
  const madeFor = [...server.origins.values()].filter((origin) => origin !== "program" && origin !== "merge");
  return { file: file().split("\n").sort().join(" ").trim(), madeFor, stillJoined: service.members() };
};

/**
 * A file that others have typed in, opened while the service is away, the
 * backend with it at first, and then both are back. And one that was closed during the outage.
 */
export const openThroughAnOutage = async () => {
  const { service, openPage, backendAway } = createWorld({ f: "a\n" });
  await typeAndGo(openPage);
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

/**
 * A file that this machine has a line of which was never saved, opened while the
 * service is away and the server answers no save.
 */
export const openWhileSavesFail = async () => {
  const { service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const before = await openPage(machine);
  await before.open();
  service.away(true);
  before.type("typed\n", { at: 0, isSaved: false });
  before.kill();
  const page = await openPage(machine);
  page.client.way.takesSaves = false;
  const isOpen = (await page.open())?.ready;
  await pass(5_000);
  page.client.way.takesSaves = true;
  await pass(60_000);
  return { isOpen, file: file(), page: page.says() };
};

/**
 * A file opened whose document says something else in the service: more, or
 * nothing any more. Or the service has just been killed, and has none of it.
 * What the page, the file and the document say a little later, and how many
 * versions were made.
 */
export const openARoom = async ({ file, typed, takenOut, isKilled }: { file: string; typed?: string; takenOut?: boolean; isKilled?: boolean }) => {
  const world = createWorld({ f: file });
  const { service, server, shared, openPage } = world;
  const page = await openPage();
  const text = world.room().getText("content");
  if (typed) text.insert(file.length, typed);
  if (takenOut) text.delete(0, file.length);
  if (isKilled) service.kill();
  await page.open();
  await pass(10_000);
  return { page: page.says(), file: world.file(), document: shared(), versions: server.versions("f").length };
};

/** A program writes the file just as it is opened, once the backend has answered and before the room is joined. */
export const openBesideAProgram = async ({ typed = "" }: { typed?: string }) => {
  const { server, shared, file, room, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  if (typed) room().getText("content").insert(0, typed);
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
  return { file: file(), document: shared(), page: page.says() };
};

/**
 * Lines typed with no connection, on a page that died of it. The next visit on
 * this machine opens the file.
 */
export const openAfterTypingOffline = async () => {
  const { server, service, shared, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  await page.open();
  backendAway(true, [page]);
  service.away(true);
  page.type("typed offline\n");
  await pass(5_000);
  page.kill();
  service.away(false);
  server.store("f", "written\na\n");
  backendAway(false, []);
  const next = await openPage(machine);
  await next.open();
  await pass(20_000);
  return { file: file(), document: shared(), page: next.says() };
};

/**
 * While the service is away a classmate saves what they typed, and among what
 * waits for it is an update that nobody can read. What somebody who then opens the
 * file sees, and what is in it once they have typed.
 */
export const openPastAnUnreadableUpdate = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  service.away(true);
  const classmate = await openPage(undefined, { by: "classmate" });
  await classmate.open();
  server.spoil("f");
  classmate.type("theirs\n");
  await pass(1_000);
  const page = await openPage();
  await page.open();
  const opened = page.says();
  if (page.room()?.ready) page.type("mine\n");
  await pass(1_000);
  return { opened, isCaughtUp: page.room()?.isCaughtUp, file: file() };
};

/**
 * A classmate types and saves while this page's connection to the service brings
 * nothing, which it doesn't notice: it hears of the new version all the same, by
 * its stream. A second later, before it asks for that by itself, it saves what is
 * on its screen, as a run does, with nothing typed.
 * What everybody has a while after the connection was made again.
 */
export const saveOverAVersionNotSeen = async () => {
  const { server, service, saves, shared, file, openPage } = createWorld({ f: "a\n" });
  const [mine, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  for (const page of [mine, classmate]) await page.open();
  service.silence(mine.room()!.doc);
  classmate.type("theirs\n");
  await pass(1_000);
  const screen = mine.says();
  const { transaction } = mine.room()!.send();
  await pass(60_000);
  return {
    screen,
    kept: server.everHad.get(transaction),
    isToTheLetter: [...saves].every(([one, { screen }]) => server.everHad.get(one) === screen),
    file: file(),
    document: shared(),
    pages: [mine.says(), classmate.says()],
  };
};
