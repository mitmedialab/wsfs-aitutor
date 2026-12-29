/**
 * What `room-store.ts`'s tests call, and some of `rooms.ts`'s: what a page takes the
 * server to have, and which version it takes its document to have, when either is
 * hard to know. Each is an afternoon in `world.harness.ts`. Imported as types only.
 */
import type { Write } from "../wsfs/contract";
import { listStashed } from "../wsfs/stash";
import { labelOf, linesOf } from "./room.harness";
import { createMachine, createWorld, pass, type Page, type World } from "./world.harness";

const wait = (ms: number) => new Promise<void>((wake) => setTimeout(wake, ms));
const ENTRY = "E-f";

/** Nothing this page saves is answered until the test says so: `turnAway` so many tries, and what the others are answered. */
const turnAway = (page: Page, tries: number, answer?: { rejected: true; reason: string }) => {
  const { submit } = page.client.transport;
  const sent: string[] = [];
  page.client.transport.submit = async (...given) => {
    if (given[1].op !== "save") return submit(...given);
    sent.push(given[1].transaction);
    if (sent.length <= tries) throw new Error("busy");
    return answer ?? submit(...given);
  };
  return sent;
};

/** The backend is started again on what it has by now, which cuts every stream. */
const restart = (...pages: Page[]) => {
  for (const { client } of pages) client.online(false);
  for (const { client } of pages) client.online(true);
};

// ── which version is in this document ────────────────────────────────────────

/**
 * A program, or a classmate, changes the file while a page has something typed and
 * not saved, which is saved so many ms later, for each of `after`: before the page
 * has heard of the change, or has it, or in between. After which of them the file
 * was ever without the change again, and whether it has both in the end.
 */
export const saveSoonAfter = async (by: "a program" | "a classmate", after: number[]) => {
  const { server, file, openPage } = createWorld({ f: "" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  await pass(3_000);
  const undone: number[] = [];
  for (const [at, ms] of after.entries()) {
    const said = `theirs ${at}.`;
    page.type(`mine ${at}.\n`, { isSaved: false });
    if (by === "a program") server.store("f", `${file()}${said}\n`);
    else classmate.type(`${said}\n`, { at: 0 });
    await pass(ms);
    page.room()!.send();
    await pass(8_000);
    const versions = server.versions("f");
    const first = versions.findIndex((text) => text.includes(said));
    if (versions.slice(first).some((text) => !text.includes(said))) undone.push(ms);
  }
  const all = after.flatMap((_, at) => [`theirs ${at}.`, `mine ${at}.`]);
  return { undone, isAllThere: all.every((one) => file().split(one).length === 2), isEverywhere: page.says() === file() && classmate.says() === file() };
};

/**
 * A page's connection to the service brings nothing more, and nobody tells it. A
 * classmate types, in two versions. What the page shows a few seconds later, though it takes itself
 * for connected; and what the file says once the page has typed as well, with the
 * service gone by then. `isToldOfAnother`: one last word of the service still
 * arrives, that the document includes the first of them.
 */
export const hearOnASilentConnection = async ({ isToldOfAnother = false }: { isToldOfAnother?: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  const { enter } = page.rooms;
  let includes: (version: string) => void = () => {};
  Object.assign(page.rooms, { enter: (...given: Parameters<typeof enter>) => ((includes = given[2].includes), enter(...given)) });
  await page.open();
  await classmate.open();
  await pass(3_000);
  service.silence(page.room()!.doc);
  classmate.type("the");
  await pass(200);
  classmate.type("irs\n");
  await pass(500);
  if (isToldOfAnother) includes(server.versionIds("f").at(-2)!);
  await pass(5_500);
  const [isLive, shown] = [page.room()!.isLive, page.says()];
  service.away(true);
  page.type("mine\n");
  await pass(60_000);
  return { isLive, shown, file: linesOf(file()), isSaved: page.room()!.unsavedSince() === undefined };
};

/**
 * A classmate types, and somebody types where they are half a second later. How
 * often their page had to ask the backend for the document until then, whether
 * their save is a version of the file or was kept beside it, and the file.
 */
export const typeAfterTheServiceSaidSo = async () => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  await pass(5_000);
  const { openDocument } = page.client.transport;
  let asked = 0;
  page.client.transport.openDocument = (...given) => ((asked += 1), openDocument(...given));
  classmate.type("theirs\n");
  await pass(500);
  page.type("mine\n", { isSaved: false });
  const { transaction } = page.room()!.send();
  await pass(300);
  return { asked, isVersion: server.versionIds("f").includes(transaction), file: linesOf(file()) };
};

/**
 * With the service away, somebody types twice at once. And then: they type, their
 * page is told nothing for a while, a classmate types on that, and the page asks
 * for the document. The answer to its own save comes last, and they type again.
 * Whether each save became a version of the file, or was kept beside it.
 */
export const typeOnTheNewestKnown = async () => {
  const { server, service, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  await pass(5_000);
  service.away(true);
  await pass(5_000);
  const isVersion = ({ transaction }: { transaction: string }) => server.versionIds("f").includes(transaction);
  const twice = [page.type("one\n")!, page.type("two\n")!];
  await pass(5_000);
  const { transport } = page.client;
  const { submit } = transport;
  transport.submit = async (...given) => {
    const answer = await submit(...given);
    await wait(7_000);
    return answer;
  };
  page.client.holdStream();
  const three = page.type("three\n")!;
  // By then the classmate's page has asked for that: it does within four seconds.
  await pass(5_000);
  classmate.type("theirs\n");
  await pass(500);
  void page.room()!.catchUp();
  await pass(3_000);
  transport.submit = submit;
  const four = page.type("four\n")!;
  await pass(1_000);
  return { twice: twice.map(isVersion), afterALateAnswer: [three, four].map(isVersion) };
};

/**
 * With the service away, many people type in one file for half a minute, a word each
 * every two seconds. Whether any page asked for the whole document more than once in
 * two seconds, whether everybody has it all within twenty seconds of the last word, and
 * whether it is everywhere.
 */
export const manyTypeAlone = async () => {
  const { service, file, openPage } = createWorld({ f: "a\n" });
  const pages = await Promise.all(Array.from({ length: 6 }, (_, n) => openPage(undefined, { by: `s${n}` })));
  const asked = pages.map(() => 0);
  for (const [n, page] of pages.entries()) {
    const { openDocument } = page.client.transport;
    page.client.transport.openDocument = async (...given) => ((asked[n]! += 1), await wait(150), openDocument(...given));
    await page.open();
  }
  service.away(true);
  await pass(6_000);
  asked.fill(0);
  for (let at = 0; at < 30; at += 2)
    for (const [n, page] of pages.entries()) {
      page.type(`${n}.${at} `);
      await pass(2_000 / pages.length);
    }
  const isOften = Math.max(...asked) > 15;
  await pass(20_000);
  return { isOften, isSoon: pages.every((page) => page.says() === pages[0]!.says()), isEverywhere: pages.every((page) => page.says() === file()) };
};

/** A page that can never reach the service has a file open that a program writes six times, a minute apart. The most seconds until the page shows one. */
export const hearAlone = async () => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const [page, other] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  Object.assign(page.rooms, { enter: () => ({ synced: false, hasAll: false, destroy: () => {} }) });
  await page.open();
  await other.open();
  let longest = 0;
  for (let n = 0; n < 6; n += 1) {
    server.store("f", `${file()}written ${n}\n`);
    let seconds = 0;
    for (; page.says() !== file() && seconds < 60; seconds += 1) await pass(1_000);
    longest = Math.max(longest, seconds);
    await pass(60_000);
  }
  return { isSoon: longest <= 5 };
};

/**
 * With the service away, somebody types and pauses five times, and hears by the
 * stream of each version they made before the save's own answer. How often the page
 * asked for the document, and whether it ever said that it is catching up.
 */
export const hearOfOwnSaves = async () => {
  const { service, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(true);
  await pass(10_000);
  const { submit, openDocument } = page.client.transport;
  let asked = 0;
  page.client.transport.submit = async (...given) => {
    const answer = await submit(...given);
    await wait(500);
    return answer;
  };
  page.client.transport.openDocument = (...given) => ((asked += 1), openDocument(...given));
  const said = new Set<string>();
  for (let n = 0; n < 5; n += 1) {
    page.type(`${n}\n`);
    for (let looks = 0; looks < 20; looks += 1) {
      await pass(250);
      said.add(labelOf(page));
    }
  }
  return { asked, isEverCatchingUp: said.has("Catching up") };
};

// ── what the server has ──────────────────────────────────────────────────────

/** What the last version was made for that some page saved, and by whom. */
const lastSaved = (server: World["server"], name = "f") => {
  const [versions, authors] = [server.versionIds(name), server.authorsOf(name)];
  const at = versions.findLastIndex((id) => server.origins.get(id) !== "merge");
  return { madeFor: server.origins.get(versions[at]!), by: authors[at] };
};

/**
 * A classmate types while the backend is away, and their page dies. The service has
 * what they typed and can't store it, and then it dies too, and stays away. The
 * file, ten minutes after the backend is back, with this page open. `types`: this
 * person had typed a line too, which the service had put in the file by then (`before`), or which is in no save
 * (`too`). `leaves`: all of that is within a second, and then their page goes, before
 * it has looked whether anything is left.
 */
export const outliveTheService = async ({ types, leaves = false }: { types?: "before" | "too"; leaves?: boolean }) => {
  const { server, service, file, openPage, backendAway } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  if (types === "before") page.type("mine\n", { isSaved: false });
  await pass(10_000);
  backendAway(true, [page, classmate]);
  classmate.type("theirs\n", { isSaved: false });
  await pass(300);
  if (types === "too") page.type("mine\n", { isSaved: false });
  classmate.kill();
  if (!leaves) await pass(20_000);
  service.away(true);
  service.kill();
  backendAway(false, [page]);
  if (leaves) page.leave();
  await pass(600_000);
  return { file: file(), ...lastSaved(server), isSaved: leaves || page.room()!.unsavedSince() === undefined };
};

/**
 * With the service away, two lines are saved, and the backend is put back to when
 * it had the first: a version that this page made. Nobody types again. `leaves`:
 * the page goes right after it has heard, and before the backend has said what it
 * has. Or it `isUntold`, types a third, and goes as that turns out to be kept beside
 * the file. The service is back ten minutes later: what a page that is gone had can
 * only be put together by that. The file then, and what the last version from a page was made for.
 */
export const goBackToAnOwnSave = async ({ leaves = false, isUntold = false }: { leaves?: boolean; isUntold?: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(true);
  page.type("one\n");
  await pass(5_000);
  const putBack = server.backUp("f");
  page.type("two\n");
  await pass(5_000);
  putBack();
  if (leaves) {
    const { openDocument } = page.client.transport;
    page.client.transport.openDocument = async (...given) => (await wait(5_000), openDocument(...given));
  }
  if (isUntold) page.type("three\n");
  else restart(page);
  if (leaves) {
    await pass(1_500);
    page.leave();
  }
  await pass(600_000);
  const { madeFor } = lastSaved(server);
  if (leaves) {
    service.away(false);
    await pass(60_000);
  }
  return { file: file(), toolbar: leaves ? undefined : labelOf(page), madeFor };
};

/**
 * Two people have the file open, with the service there, as the backend is put back
 * to before their last line. Nobody types again. The service has that line, and
 * nobody tells it that the backend hasn't. The file and what both toolbars say a
 * minute later.
 */
export const goBackUnderTheService = async () => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const pages = [await openPage(), await openPage(createMachine(), { by: "somebody else" })] as const;
  for (const page of pages) await page.open();
  pages[0].type("one\n");
  await pass(10_000);
  const putBack = server.backUp("f");
  pages[1].type("two\n");
  await pass(10_000);
  putBack();
  restart(...pages);
  await pass(60_000);
  return { file: file(), toolbars: pages.map(labelOf) };
};

/**
 * Two lines are saved, the backend is put back to when it had the first, and the
 * service is started again on that. The service tells the page which version its
 * document includes before the backend tells it where the file is, or after
 * (`isFirst`). `isNews`: the page was loaded with both lines there, and never heard
 * of the version with one. The page goes a second later (`leaves`), or stays and
 * nobody types. The file a minute later, with no service (`alone`), and once that is back.
 */
export const goBackAsTheServiceSaysSo = async ({ isFirst, isNews = false, leaves = false }: { isFirst: boolean; isNews?: boolean; leaves?: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const first = await openPage();
  await first.open();
  first.type("one\n");
  await pass(10_000);
  const putBack = server.backUp("f");
  const version = server.versionIds("f").at(-1)!;
  first.type("two\n");
  await pass(10_000);
  const page = isNews ? await openPage(undefined, { by: "somebody else" }) : first;
  const { enter } = page.rooms;
  let includes: (version: string) => void = () => {};
  Object.assign(page.rooms, { enter: (...given: Parameters<typeof enter>) => ((includes = given[2].includes), enter(...given)) });
  await page.rooms.close(ENTRY);
  await page.open();
  await pass(10_000);
  if (isNews) first.kill();
  service.away(true);
  service.kill();
  putBack();
  if (isFirst) includes(version);
  const { openDocument } = page.client.transport;
  if (leaves) page.client.transport.openDocument = async (...given) => (await wait(5_000), openDocument(...given));
  restart(page);
  await pass(500);
  if (!isFirst) includes(version);
  await pass(500);
  if (leaves) page.leave();
  await pass(60_000);
  const alone = file();
  service.away(false);
  await pass(60_000);
  return { alone, file: file() };
};

/**
 * The same, and as the page is told, before it takes that in, its author takes the
 * second line out again. That save says what the file does. Then they type a third
 * line, and the page goes. The file once the service is back.
 */
export const goBackAroundASave = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(true);
  page.type("one\n");
  await pass(5_000);
  const putBack = server.backUp("f");
  page.type("two\n");
  await pass(5_000);
  putBack();
  const { initialize } = page.client.transport;
  page.client.transport.initialize = async (...given) => {
    page.client.transport.initialize = initialize;
    const answer = await initialize(...given);
    const { text } = page.room()!;
    text.delete(text.length - "two\n".length, "two\n".length);
    page.room()!.send().settled.catch(() => undefined);
    return answer;
  };
  restart(page);
  await pass(10_000);
  page.type("three\n");
  await pass(5_000);
  page.leave();
  service.away(false);
  await pass(120_000);
  return { file: file() };
};

/**
 * A classmate has saved two lines and gone, and somebody opens the file, who types a
 * third (`types`) or only looks. Then the backend is put back to when it had one line:
 * a version that this page never heard of. The service has all of it, and nobody tells
 * it that the backend hasn't. The page goes so many ms after it hears, or closes the
 * file. The file two minutes later, and what each save since the backup was made for.
 */
export const goBackToWhatNobodyHeardOf = async (how: "the page goes" | "the file is closed", after: number, { types = false }: { types?: boolean } = {}) => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const classmate = await openPage(undefined, { by: "classmate" });
  await classmate.open();
  classmate.type("one\n");
  await pass(10_000);
  const putBack = server.backUp("f");
  classmate.type("two\n");
  await pass(10_000);
  classmate.leave();
  await pass(5_000);
  const page = await openPage();
  await page.open();
  await pass(5_000);
  if (types) page.type("mine\n");
  await pass(15_000);
  const before = new Set(server.origins.keys());
  putBack();
  restart(page);
  await pass(after);
  if (how === "the page goes") page.leave();
  else await page.rooms.close(ENTRY);
  await pass(120_000);
  const since = [...server.origins].filter(([id, origin]) => !before.has(id) && origin !== "merge");
  return { file: file(), madeFor: since.map(([, origin]) => origin) };
};

/**
 * A file has another document than a page has heard of: a classmate began it, or the
 * file was made again. The page opens the file, and before anybody can have typed there
 * the backend names the other. `isUnsaved`: this computer has a copy of the one the
 * page knew, with a line in it from an earlier visit. `isShown`: the page has the text
 * that it knows the file to have, and so shows that for a moment; or else nothing. What the page shows, how often its
 * person is told of the history, and what is in that.
 */
export const goOnBeforeAnythingIsTyped = async ({ isUnsaved = false, isShown = true }: { isUnsaved?: boolean; isShown?: boolean }) => {
  const { server, service, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const classmate = await openPage(undefined, { by: "classmate" });
  if (isUnsaved) {
    const before = await openPage(machine);
    await before.open();
    await pass(3_000);
    before.client.online(false);
    service.away(true);
    before.type("never saved\n", { isSaved: false });
    await pass(100);
    before.kill();
    service.away(false);
  }
  const page = await openPage(machine);
  const { content } = page.client.transport;
  page.client.transport.content = async (...given) => (await wait(60_000), content(...given));
  if (!isShown) {
    server.store("f", "never fetched\n");
    await pass(500);
  }
  page.client.holdStream();
  if (isUnsaved) server.makeAgain("f", "a\n");
  server.store("f", "changed\n");
  await pass(500);
  await classmate.open();
  classmate.type("theirs\n");
  await pass(3_000);
  await page.open();
  await pass(10_000);
  return { page: page.says(), told: page.inHistory.length, history: server.refused };
};

/**
 * The backend is put back to before a page's second line, and is then given its third,
 * which was still in that page's outbox: the characters that one comes after are
 * nowhere but on that machine. A classmate opens the file and types. The file a minute
 * later, the classmate's toolbar, who made the version it is at, and which versions
 * lack a line of one before; and the lines of the file once it is opened on the first
 * machine again, in no order: where the classmate's is among them is Yjs's to say.
 */
export const typeWhereSomethingIsMissing = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  await page.open();
  await pass(3_000);
  service.away(true);
  page.type("one\n");
  await pass(5_000);
  const putBack = server.backUp("f");
  page.type("two\n");
  await pass(5_000);
  page.client.way.takesSaves = false;
  page.type("three\n")!.settled.catch(() => undefined);
  await pass(300);
  page.kill();
  putBack();
  const again = await openPage(machine);
  await pass(5_000);
  service.away(false);
  const classmate = await openPage(undefined, { by: "classmate" });
  await classmate.open();
  await pass(3_000);
  classmate.type("theirs\n", { isSaved: false });
  await pass(60_000);
  const lacking = { file: file(), toolbar: labelOf(classmate), by: server.savedBy("f") };
  await again.open();
  await pass(60_000);
  const versions = server.versions("f").map((text) => text.split("\n"));
  const undone = versions.filter((lines, at) => versions.slice(0, at).flat().some((line) => !lines.includes(line))).length;
  return { lacking, undone, lines: linesOf(file()), toolbar: labelOf(again) };
};

/**
 * The tutor writes the file, and before the service has made that in the document the
 * backend is put back to before it: the service waits for a write that is nowhere any
 * more. Then somebody types. The file a minute later, who made that version, and
 * their toolbar.
 */
export const goBackBeforeAWrite = async () => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  page.type("one\n");
  await pass(10_000);
  const putBack = server.backUp("f");
  const { merge } = server.documents;
  server.documents.merge = () => {
    throw new Error("busy");
  };
  server.store("f", `${file()}tutor\n`);
  await pass(3_000);
  putBack();
  server.documents.merge = merge;
  restart(page);
  await pass(3_000);
  page.type("two\n", { isSaved: false });
  await pass(60_000);
  return { file: file(), by: server.savedBy("f"), toolbar: labelOf(page) };
};

/**
 * A morning's work is saved, and the backend is put back to a backup of the night,
 * which knows of no document yet. So the file has another one, and this page's
 * saves are nowhere. What the page shows then, whether its person is told that
 * something is in the file's history, and what is.
 */
export const goBackToAnotherDocument = async ({ isPending = false }: { isPending?: boolean }) => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  const putBack = server.backUp("f");
  server.store("f", "a\nfrom the tutor\n");
  await page.open();
  await pass(1_000);
  page.type("all morning\n");
  await pass(5_000);
  if (isPending) {
    page.client.way.takesSaves = false;
    page.type("and noon\n")!.settled.catch(() => undefined);
    await pass(300);
  }
  putBack();
  page.client.way.takesSaves = true;
  restart(page);
  await pass(60_000);
  return { page: page.says(), told: page.inHistory.length, history: server.refused };
};

/**
 * The first try of a save fails, and the second is taken. Then the page goes, or
 * `isClosed`: its tab is closed, with a line in it by a classmate whose page died
 * before it saved, and the service with it. What was asked for as it went, and the
 * file.
 */
export const goAfterAFailedTry = async ({ isClosed = false }: { isClosed?: boolean }) => {
  const { service, file, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  await pass(3_000);
  const sent = turnAway(page, 1);
  page.type("mine\n")!.settled.catch(() => undefined);
  await pass(60_000);
  const before = sent.length;
  if (isClosed) {
    classmate.type("theirs\n", { isSaved: false });
    await pass(300);
    classmate.kill();
    service.away(true);
    service.kill();
    await page.rooms.close(ENTRY);
  } else page.leave();
  await pass(60_000);
  return { tries: before, asked: sent.length - before, notes: listStashed("WS-1").length, file: linesOf(file()) };
};

/**
 * With the service away, what the toolbar says ten seconds and ten minutes after a
 * save that the server refuses, and how often it was sent. `at`: on the first try; on the second, the
 * first having had no answer; or since its author may only read by now. And
 * what it says once something more was typed, which is taken, or would be.
 */
export const beRefused = async (at: "the first try" | "the second try" | "access is gone") => {
  const { server, service, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  const { submit } = page.client.transport;
  service.away(true);
  const refusal = { rejected: true, reason: "this save can't be read" } as const;
  const sent = turnAway(page, at === "the second try" ? 1 : 0, at === "access is gone" ? undefined : refusal);
  if (at === "access is gone") server.makeReader("me");
  page.type("typed\n")!.settled.catch(() => undefined);
  await pass(10_000);
  const soon = labelOf(page);
  await pass(600_000);
  const later = labelOf(page);
  const times = new Set(sent).size;
  page.client.transport.submit = submit;
  page.type("more\n");
  await pass(10_000);
  return { soon, later, times, then: labelOf(page) };
};

/**
 * With the service away, a save waits to be sent, and a classmate has a write applied
 * under its id. The page hears of that write while its save waits, or only when it is
 * connected again. Which saves the server answered, what the toolbar says, both before the
 * service is back, and whether everybody's words are in the file once, when it is.
 */
export const haveTheIdTaken = async (heard: "while it waits" | "as it connects") => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(5_000);
  service.away(true);
  await pass(3_000);
  if (heard === "while it waits") page.client.way.takesSaves = false;
  else page.client.online(false);
  const answers: string[] = [];
  const { submit, initialize } = page.client.transport;
  page.client.transport.submit = async (...given) => {
    const answer = await submit(...given);
    answers.push(answer.rejected ? answer.reason : given[1].transaction === transaction ? "stored" : "stored under another id");
    return answer;
  };
  page.client.transport.initialize = async (...given) => {
    const snapshot = await initialize(...given);
    answers.push(...snapshot.rejected_transactions.map(({ reason }) => reason));
    return snapshot;
  };
  const { transaction } = page.type("mine\n")!;
  await pass(300);
  const theirs = { op: "write", transaction, id: "E-f", content_version: server.versionIds("f").at(-1), content: { type: "text", content: "a\ntheirs\n" }, draft: false };
  void server.client("classmate").transport.submit("WS-1", theirs as unknown as Write);
  await pass(5_000);
  page.client.online(true);
  // Its connection answers for it then, and not a request of its own.
  if (heard === "as it connects") page.client.way.takesSaves = false;
  await pass(10_000);
  page.client.way.takesSaves = true;
  await pass(60_000);
  const toolbar = labelOf(page);
  /** What a program on the page reads. */
  const { read } = page.workspace;
  const reads = read("f").then((payload) => payload?.kind === "text" && payload.text);
  await pass(1_000);
  const isReadRight = (await reads) === file();
  service.away(false);
  await pass(60_000);
  return { answers, isReadRight, toolbar, isAllThere: ["mine", "theirs"].every((word) => file().split(word).length === 2) };
};

/** Fourteen million characters are typed at once with the service away, which is more than a save can carry. What the toolbar says, and how many saves went out. */
export const typeMoreThanASaveCarries = async () => {
  const { service, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(true);
  const sent = turnAway(page, 0);
  page.type("x".repeat(14_000_000), { isSaved: false });
  page.room()!.send().settled.catch(() => undefined);
  await pass(5_000);
  return { toolbar: labelOf(page), why: page.room()!.refusal()?.why, sent: sent.length };
};

/**
 * Words that this machine alone has, of a page that died, are on screen with both
 * the backend and the service away, or for somebody who may only read, the backend
 * there. What the toolbar says in a minute, and once all is back, and what the last
 * save was made for.
 */
export const openUnsavedWords = async ({ readonly = false }: { readonly?: boolean }) => {
  const { server, service, openPage, file } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const before = await openPage(machine);
  await before.open();
  await pass(3_000);
  before.client.online(false);
  service.away(true);
  before.type("never saved\n", { isSaved: false });
  await pass(100);
  before.kill();
  const page = await openPage(machine, { readonly });
  if (!readonly) page.client.online(false);
  await page.open();
  await pass(60_000);
  const [screen, toolbar] = [page.says(), labelOf(page)];
  page.client.online(true);
  await pass(60_000);
  const { madeFor } = lastSaved(server);
  service.away(false);
  await pass(60_000);
  return { screen, toolbar, then: labelOf(page), file: file(), madeFor };
};

/**
 * A classmate types, and somebody who typed nothing is there. Their page fails to
 * fetch the file's new text once, or it goes in the moment before the file says what
 * the classmate typed. By whom the file's versions are a minute later.
 */
export const lookOn = async (how: "a fetch fails" | "the page goes" | "their own is saved, and the page goes" | "their own is kept beside, and the page goes" | "the file is closed") => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(undefined, { by: "looks on" }), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  await pass(5_000);
  const { content } = page.client.transport;
  let fails = how === "a fetch fails" ? 1 : 0;
  page.client.transport.content = async (...given) => {
    if (fails-- > 0) throw new Error("503");
    return content(...given);
  };
  if (how === "their own is saved, and the page goes") page.type("mine\n");
  if (how === "their own is kept beside, and the page goes") {
    // Both at once, and theirs gets there last: it is kept beside. The service makes a version of both, and the classmate types on and on.
    const { submit } = page.client.transport;
    page.client.transport.submit = async (...given) => (await wait(300), submit(...given));
    classmate.type("at once\n", { at: 0 });
    page.type("mine\n");
    for (let n = 0; n < 12; n += 1) {
      await pass(1_000);
      classmate.type(`${n} `, { at: 0, isSaved: n % 2 === 0 });
    }
  }
  await pass(300);
  classmate.type("theirs\n", { isSaved: how === "a fetch fails" });
  await pass(300);
  if (how.endsWith("the page goes")) page.leave();
  if (how === "the file is closed") await page.rooms.close(ENTRY);
  if (how !== "a fetch fails") classmate.room()!.send();
  await pass(60_000);
  const by = server.authorsOf("f").slice(1);
  // How many versions the service made of both, and of what the classmate typed, depends on when it was asked.
  return { by: how.includes("beside") ? [...new Set(by)].filter((one) => one !== "nobody") : by, kept: server.keptBy("looks on") };
};

/**
 * A classmate types, and somebody else's page shows it, who typed nothing, or
 * something of their own too (`types`), all of which is in the file. Then the file is
 * something else. What each text was made for that the page keeps then, and how often
 * its person is told that something of theirs is in the history.
 */
export const keepWhatOthersTyped = async (became: "another document" | "bytes" | "deleted", { types = false }: { types?: boolean } = {}) => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const [page, classmate] = [await openPage(undefined, { by: "looks on" }), await openPage(undefined, { by: "classmate" })];
  await page.open();
  await classmate.open();
  classmate.type("theirs\n");
  await pass(5_000);
  if (types) page.type("mine\n");
  await pass(5_000);
  const before = new Set(server.origins.keys());
  classmate.kill();
  if (became === "another document") {
    server.makeAgain("f", "a\n");
    restart(page);
  } else if (became === "bytes") server.storeBytes("f", "image/png");
  else server.remove("f");
  await pass(30_000);
  const ofPages = [...server.origins].filter(([id, origin]) => !before.has(id) && origin !== "program" && origin !== "merge");
  return { madeFor: ofPages.map(([, origin]) => origin), told: page.inHistory.length };
};

/**
 * Somebody's computer has a copy of a file's document. Bytes are written over the file
 * and then text again, so that it has another, and a classmate types in that. The
 * first one loads a page and types as soon as they can, while the backend is slow to
 * give the document. `isUnsaved`: their copy has a line that was never saved. The file,
 * what is in its history, and how often they are told of that.
 */
export const openOnAnOldCopy = async ({ isUnsaved = false }: { isUnsaved?: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const before = await openPage(machine);
  await before.open();
  await pass(3_000);
  if (isUnsaved) {
    before.client.online(false);
    service.away(true);
    before.type("never saved\n", { isSaved: false });
    await pass(100);
  }
  before.kill();
  service.away(false);
  server.makeAgain("f");
  const classmate = await openPage(undefined, { by: "classmate" });
  await classmate.open();
  classmate.type("theirs\n");
  await pass(5_000);
  const page = await openPage(machine);
  await page.workspace.read("f");
  const { openDocument } = page.client.transport;
  page.client.transport.openDocument = async (...given) => (await wait(3_000), openDocument(...given));
  void page.opening();
  await pass(2_000);
  page.type("at once\n")?.settled.catch(() => undefined);
  await pass(4_000);
  page.type("later\n");
  await pass(30_000);
  return { file: linesOf(file()), isEverywhere: page.says() === file(), history: server.refused, told: page.inHistory.length };
};

/**
 * Two tabs of one computer have a file open that gets another document while neither
 * can be told. One is opened again, and goes on in that. The other types a word
 * still, and is killed before that is saved. What the file and its history say once the
 * file is opened there again, and after one more time.
 */
export const typeInATabLeftBehind = async () => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const [first, left] = [await openPage(machine), await openPage(machine)];
  for (const page of [first, left]) await page.open();
  await pass(3_000);
  left.client.online(false);
  service.away(true);
  server.makeAgain("f");
  first.kill();
  for (const word of ["never saved\n", undefined, undefined]) {
    const page = await openPage(machine);
    await page.open();
    await pass(5_000);
    if (word !== undefined) left.type(word, { isSaved: false });
    await pass(100);
    left.kill();
    page.kill();
  }
  return { file: file(), history: server.refused };
};

/** A file is deleted while its author types on. The page goes, or is killed, in the same half second as the last word, whether or not that is on its way by then. What is in the file's history once the next page was opened. */
export const typeInADeletedFile = async ({ isLost = false, isSaved = false }: { isLost?: boolean; isSaved?: boolean }) => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  server.remove("f");
  await pass(1_000);
  const became = page.room()!.replacement;
  page.type("typed after\n", { isSaved })?.settled.catch(() => undefined);
  if (isLost) page.client.way.takesSaves = false;
  page.leave();
  await pass(5_000);
  await openPage();
  await pass(5_000);
  return { isDeleted: became?.mime === null, history: server.refused, notes: listStashed("WS-1").length };
};

/**
 * Somebody types, and before that is saved the file is deleted. They type a word more.
 * Then it is brought back, with the service there or away meanwhile. What the toolbar
 * said until then, what a page opened after that shows, and the file, once the service
 * is back.
 */
export const bringBackADeletedFile = async ({ isAway }: { isAway: boolean }) => {
  const { server, service, file, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  await page.open();
  await pass(3_000);
  service.away(isAway);
  await pass(6_000);
  page.type("before\n", { isSaved: false });
  await pass(100);
  server.remove("f");
  await pass(1_000);
  page.type("since\n")?.settled.catch(() => undefined);
  await pass(5_000);
  const toolbar = labelOf(page);
  await page.rooms.close(ENTRY);
  await pass(1_000);
  server.putBack("f");
  await pass(5_000);
  service.away(false);
  await pass(60_000);
  const next = await openPage(undefined, { by: "classmate" });
  await next.open();
  await pass(5_000);
  return { toolbar, file: file(), page: next.says() };
};

// ── how a document begins ────────────────────────────────────────────────────

const [BEFORE, WRITTEN] = ["score,name\n1,ada\n", "score,name\n7,grace\n8,lin\n"];
/**
 * A program on this page writes a file that is closed, and the write waits: there is
 * no connection, or the server is busy. The file is opened, so that its document
 * begins here, and a classmate opens it too, or types in it. What the page said it
 * says as it was opened, and in the end the file, by its lines, whether everybody
 * and the document say the same, and whether the write is in its author's history
 * instead.
 */
export const openOnAWaitingWrite = async ({ isBusy = false, classmate = "none", types = false }: { isBusy?: boolean; classmate?: "none" | "looks" | "types"; types?: boolean }) => {
  const { server, file, shared, openPage } = createWorld({ f: BEFORE });
  const [page, other] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  await page.workspace.read("f");
  if (isBusy) page.client.way.takesSaves = false;
  else page.client.online(false);
  page.workspace.write("f", WRITTEN).settled.catch(() => undefined);
  await pass(500);
  await page.open();
  const opened = page.says() === BEFORE ? "before" : page.says() === WRITTEN ? "written" : page.says();
  if (classmate !== "none") await other.open();
  if (classmate === "types") other.type("9,hedy\n");
  if (types) page.type("9,mine\n")?.settled.catch(() => undefined);
  await pass(3_000);
  if (isBusy) page.client.way.takesSaves = true;
  else page.client.online(true);
  await pass(90_000);
  const said = [page.says(), shared(), ...(classmate === "none" ? [] : [other.says()])];
  return { opened, file: file().split("\n").sort().join(" ").trim(), isEverywhere: said.every((text) => text === file()), isInHistory: server.refused.includes(WRITTEN) };
};

/**
 * Somebody opens and types in a file after this page was loaded, which hasn't
 * opened it. Then it does, on a slow connection or on none for a minute, and
 * types at once if it can. Whether its document has the file's name, how often its
 * person is told that something is only in the history, and the file.
 */
export const openAfterOthersBegan = async ({ isOffline = false }: { isOffline?: boolean }) => {
  const { server, file, openPage } = createWorld({ f: "a\n" });
  const classmate = await openPage(undefined, { by: "classmate" });
  const page = await openPage();
  await classmate.open();
  classmate.type("theirs\n");
  await pass(3_000);
  await page.workspace.read("f");
  const { openDocument } = page.client.transport;
  page.client.transport.openDocument = async (...given) => (await wait(200), openDocument(...given));
  if (isOffline) page.client.online(false);
  void page.opening();
  await pass(100);
  const isNamed = [undefined, server.documentName("f")].includes(page.room()?.document);
  if (isOffline) {
    await pass(60_000);
    page.client.online(true);
  }
  await pass(20_000);
  page.type("mine\n");
  await pass(20_000);
  return { isNamed, told: page.inHistory.length, file: file(), page: page.says(), history: server.refused };
};

/**
 * A browser that keeps nothing has a file open with no service, whose last save
 * waits. Its tab is closed and opened again, and typed in. The file once
 * everything is back, by its lines, and whether the page and the document say it.
 */
export const reopenWithNoDisk = async () => {
  const { service, file, shared, openPage } = createWorld({ f: "a\n" });
  const page = await openPage();
  Object.assign(page.rooms, { persist: { documentsOf: () => [], keep: () => ({ whenLoaded: Promise.resolve(), stop: async () => {}, handOver: () => () => {} }) } });
  await page.workspace.read("f");
  service.away(true);
  await page.open();
  await pass(500);
  page.client.online(false);
  page.type("typed\n")!.settled.catch(() => undefined);
  await pass(300);
  await page.rooms.close(ENTRY);
  await page.open();
  page.type("and on\n")?.settled.catch(() => undefined);
  await pass(1_000);
  page.client.online(true);
  await pass(30_000);
  service.away(false);
  await pass(60_000);
  return { file: linesOf(file()), isEverywhere: page.says() === file() && shared() === file() };
};
