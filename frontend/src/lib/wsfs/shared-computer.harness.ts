/**
 * Two people who use one browser, one after the other, in a workspace that is
 * both of theirs: what the first leaves waiting is theirs. And one person with a
 * file open in two tabs. Imported by `kept.ts` and `indexed.ts` as types only.
 */
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { onTestFinished, vi } from "vitest";
import { persistenceMechanism } from "./indexed";
import { typed } from "./fixtures.harness";
import { judgingServer, tick } from "./judging-server.harness";
import { keepUnder } from "./kept";
import { textOf as readText, type Entry } from "./outbox";
import type { Workspace } from "./types";
import { connect } from "./workspace";

/** An update with nothing in it: what the file says is what this is about, and not its document. */
const NOTHING = new Uint8Array([0, 0]);

/**
 * Ada types with no connection and goes. Ben signs in, opens the same
 * workspace and goes, and Ada comes back. `inBetween` is what the file says
 * once Ben has been there, and `savedBy` is whose its last version is.
 */
export const takeTurns = async (what: "a save waiting" | "typing as the page went") => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  onTestFinished(() => (vi.unstubAllGlobals(), localStorage.clear()));
  const server = judgingServer({ f: "start\n" });

  const visit = async (person: string) => {
    const { transport, online } = server.client(person);
    const keptUnder = keepUnder("WS-1", person);
    const store = await persistenceMechanism(keptUnder);
    const { bytes, outboxStore, restoredOutbox } = store;
    const timing = { watchdogMs: 60_000, minBackoffMs: 5, maxBackoffMs: 20 };
    const workspace = connect({ workspace: "WS-1", keptUnder, transport, timing, bytes, outboxStore, restoredOutbox });
    await tick(50);
    await workspace.recover();
    await tick(50);
    return { workspace, online, leave: async () => (await store.flush(), workspace.stop()) };
  };

  const ada = await visit("ada");
  ada.online(false);
  await ada.workspace.read("f");
  if (what === "a save waiting") ada.workspace.write("f", "start\nAda's\n").settled.catch(() => undefined);
  else {
    const document = server.documentName("f");
    ada.workspace.rescue("E-f", typed("start\nAda's\n", { document, since: document, update: NOTHING }));
  }
  await tick(30);
  await ada.leave();
  await (await visit("ben")).leave();
  const inBetween = server.text("f");
  await (await visit("ada")).leave();
  return { inBetween, file: server.text("f"), savedBy: server.savedBy("f") };
};

/** Long enough that a save behind another is kept as its difference. */
const LONG = "a line of the file, long enough for a difference to be the smaller\n".repeat(6);
const SAVES = 4;
/** The first two say the same in both tabs, so both name the same bytes. */
const textOf = (tab: string, nth: number) =>
  LONG + Array.from({ length: nth + 1 }, (_, n) => (n < 2 ? `both ${n}\n` : `tab ${tab} ${n}\n`)).join("");

/**
 * One person has a file open in two tabs, A and B, and types in both with no
 * connection: `SAVES` saves in each, one behind another. Then the connection is
 * back: which saves the server never had as they were typed, what a tab gave up
 * as lost, and how many still wait on the disk. In each tab a snapshot is taken
 * after the last save, and a run made against it: which of those the server has
 * otherwise, or not at all. Several browsers do it at once,
 * each a little later than the one before.
 */
export const saveInTwoTabs = async (
  how: "both come back" | "A is closed, and a third tab opened" | "A is closed, and a third tab opened once B has sent its own" | "B comes back first" | "B is opened while A's wait",
) => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  onTestFinished(() => void vi.unstubAllGlobals());

  const browser = async (nth: number) => {
    const server = judgingServer({ f: LONG });
    const keptUnder = keepUnder("WS-1", `ada ${nth}`);
    const lost: string[] = [];
    const typedTexts = new Map<string, { name: string; text: string }>();
    /** Each tab's snapshot, the save it was taken after, and its run. */
    const taken: { tab: string; snapshot: string; save: string; run: string }[] = [];
    /** A tab, which has a connection for long enough to load, and keeps it if it `staysOnline`. */
    const open = async (staysOnline = false) => {
      const { transport, online } = server.client("ada");
      const store = await persistenceMechanism(keptUnder);
      const { bytes, outboxStore, restoredOutbox } = store;
      const timing = { watchdogMs: 60_000, minBackoffMs: 5, maxBackoffMs: 20 };
      const onLoss = (entries: { transaction: string }[]) => void lost.push(...entries.map(({ transaction }) => typedTexts.get(transaction)?.name ?? transaction));
      const workspace = connect({ workspace: "WS-1", keptUnder, transport, timing, bytes, outboxStore, restoredOutbox, onLoss });
      onTestFinished(() => workspace.stop());
      await tick(50);
      if (!staysOnline) online(false);
      return { workspace, online, flush: store.flush };
    };
    const document = server.documentName("f");
    const type = (tab: string, workspace: Workspace) => {
      let since = document;
      for (let n = 0; n < SAVES; n += 1) {
        const text = textOf(tab, n);
        const { transaction, settled } = workspace.save("E-f", typed(text, { document, since, update: NOTHING }));
        settled.catch(() => undefined);
        typedTexts.set(transaction, { name: `${tab}${n + 1}`, text });
        since = transaction;
      }
      const snapshot = workspace.snapshot(["E-f"]);
      const run = workspace.recordExecution("E-f", snapshot.transaction, ["printed"], true);
      for (const { settled } of [snapshot, run]) settled.catch(() => undefined);
      taken.push({ tab, snapshot: snapshot.transaction, save: since, run: run.transaction });
    };
    const missing = () => [...typedTexts].filter(([transaction, { text }]) => server.everHad.get(transaction) !== text).map(([, { name }]) => name);

    const a = await open();
    if (how === "B is opened while A's wait") {
      type("A", a.workspace);
      await tick(40);
      await a.flush();
    }
    // It finds what A left on the disk, and sends that while A still has it too.
    const b = await open();
    if (how !== "B is opened while A's wait") type("A", a.workspace);
    type("B", b.workspace);
    await tick(40);
    await Promise.all([a.flush(), b.flush()]);
    const onDisk = (await persistenceMechanism(keptUnder)).restoredOutbox.entries;
    const chained = onDisk.filter(({ basis }) => basis !== undefined).length;

    if (how === "A is closed, and a third tab opened") {
      a.workspace.stop();
      await open(true);
      await tick(nth * 3);
      b.online(true);
    } else if (how === "A is closed, and a third tab opened once B has sent its own") {
      a.workspace.stop();
      b.online(true);
      for (let n = 0; n < 400 && missing().some((name) => name.startsWith("B")); n += 1) await tick();
      await tick(100); // B lets go of what only its own saves needed
      await open(true);
    } else {
      b.online(true);
      if (how === "B comes back first") await tick(1 + nth * 4);
      a.online(true);
    }
    for (let n = 0; n < 400 && missing().length > 0 && lost.length === 0; n += 1) await tick();
    // What was answered leaves the disk a little later.
    let waiting = -1;
    for (let n = 0; n < 20 && waiting !== 0; n += 1) {
      await tick(100);
      waiting = (await persistenceMechanism(keptUnder)).restoredOutbox.entries.length;
    }
    const misnamed = taken
      .filter(({ snapshot, save, run }) => server.snapshots.get(snapshot)?.get("E-f") !== save || server.runs.get(run) !== snapshot)
      .map(({ tab }) => tab);
    return { missing: missing(), lost, misnamed, waiting, chained };
  };

  const browsers = await Promise.all(Array.from({ length: 6 }, (_, nth) => browser(nth)));
  return {
    missing: browsers.flatMap(({ missing }, nth) => missing.map((name) => `${nth}: ${name}`)),
    lost: browsers.flatMap(({ lost }, nth) => lost.map((name) => `${nth}: ${name}`)),
    misnamed: browsers.flatMap(({ misnamed }, nth) => misnamed.map((tab) => `${nth}: ${tab}`)),
    waiting: browsers.map(({ waiting }) => waiting),
    /** That there was anything to lose: saves kept as their difference from another, in each tab that was typed in while the other waited. */
    isChained: browsers.every(({ chained }) => chained >= (how === "B is opened while A's wait" ? SAVES - 1 : 2 * (SAVES - 1))),
  };
};

/**
 * One person has a file open in two tabs, and in A no request gets an answer, though it
 * hears what the server says. A makes three saves, or a program there writes three times,
 * each kept as its difference from the one before. B is opened, finds them, lands the
 * first, and gets no answer either. A hears that the first has landed, at once or once
 * its connection is back, and both are closed. What is `onDisk` then, by the text it was;
 * and once a third tab has sent that, which texts the server `neverHad`, and what any tab
 * gave up as lost.
 */
export const hearLate = async (what: "saves" | "a program's writes", when: "at once" | "later") => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  onTestFinished(() => (vi.unstubAllGlobals(), localStorage.clear()));
  const server = judgingServer({ f: LONG });
  const keptUnder = keepUnder("WS-1", "ada");
  const lost: string[] = [];
  /** A tab whose requests are answered up to the nth. */
  const open = async (answered: number) => {
    const { transport, online } = server.client("ada");
    const { submit } = transport;
    let asked = 0;
    transport.submit = (...given) => ((asked += 1) <= answered ? submit(...given) : new Promise(() => {}));
    const store = await persistenceMechanism(keptUnder);
    const { bytes, outboxStore, restoredOutbox } = store;
    const timing = { watchdogMs: 60_000, minBackoffMs: 5, maxBackoffMs: 20 };
    const onLoss = (entries: { why: string }[]) => void lost.push(...entries.map(({ why }) => why));
    const workspace = connect({ workspace: "WS-1", keptUnder, transport, timing, bytes, outboxStore, restoredOutbox, onLoss });
    onTestFinished(() => workspace.stop());
    await tick(50);
    return { workspace, online, flush: store.flush };
  };

  const a = await open(0);
  await a.workspace.read("f");
  const document = server.documentName("f");
  const typedTexts = new Map<string, string>();
  let since = document;
  for (let n = 0; n < 3; n += 1) {
    const text = textOf("A", n);
    const { transaction, settled } =
      what === "saves" ? a.workspace.save("E-f", typed(text, { document, since, update: NOTHING })) : a.workspace.write("f", text);
    settled.catch(() => undefined);
    typedTexts.set((since = transaction), text);
  }
  await tick(60);
  await a.flush();
  if (when === "later") a.online(false);
  // Opening sends the first in one request with what else waits; those behind go one at a time, and get no answer.
  const b = await open(0);
  await tick(200);
  await b.flush();
  if (when === "later") a.online(true);
  await tick(200);
  await a.flush();
  a.workspace.stop();
  b.workspace.stop();

  const next = await persistenceMechanism(keptUnder);
  const say = async (entry: Entry) => {
    const { transaction } = entry.request;
    const text = await readText(entry, next.bytes).catch((reason: Error) => reason.name);
    return `${[...typedTexts.keys()].indexOf(transaction) + 1}: ${text === typedTexts.get(transaction) ? "as it was" : text}`;
  };
  const onDisk = await Promise.all(next.restoredOutbox.entries.map(say));
  const c = await open(Infinity);
  await tick(300);
  await c.flush();
  const neverHad = [...typedTexts].flatMap(([transaction, text], n) => (server.everHad.get(transaction) === text ? [] : [n + 1]));
  return { onDisk, neverHad, lost };
};
