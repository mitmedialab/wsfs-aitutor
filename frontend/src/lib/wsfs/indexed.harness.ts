/**
 * What `indexed.ts`'s tests call: the two questions it asks the browser,
 * answered by a stand-in `navigator.storage`, and the durable outbox itself
 * over `fake-indexeddb` -- a fresh, empty IndexedDB for every test, installed
 * as the global the module reaches for. A "reload" is a second
 * `persistenceMechanism` against the same one, which is all a new page load
 * is to this module. Imported as a type only.
 */
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { v7 } from "uuid";
import { onTestFinished } from "vitest";
import { digestOf } from "./bytes";
import { write } from "./fixtures.harness";
import {
  evictable,
  persistenceMechanism,
  requestPersistence,
  startPersistence,
} from "./indexed";
import type { Write } from "./contract";
import { encodeDelta, queue, textOf, type Entry } from "./outbox";
import { anythingUnsaved } from "./unsaved";

type Says = "yes" | "no" | "nothing" | "throws";

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** Put `value` where `name` was on `on`, and put the original back after the test. */
const replace = (on: object, name: string, value: unknown) => {
  const real = Object.getOwnPropertyDescriptor(on, name);
  Object.defineProperty(on, name, { configurable: true, writable: true, value });
  onTestFinished(() => {
    if (real) Object.defineProperty(on, name, real);
    else delete (on as Record<string, unknown>)[name];
  });
};

const storage = (says: Says) => {
  const answer = async () => {
    if (says === "throws") throw new Error("denied");
    return says === "yes";
  };
  replace(
    navigator,
    "storage",
    says === "nothing" ? undefined : { persisted: answer, persist: answer },
  );
};

export const evictableWhen = (persistent: Says) => (storage(persistent), evictable());

export const requestPersistenceWhen = (grant: Says) => (storage(grant), requestPersistence());

/** An empty IndexedDB of this test's own, where the module looks for one. */
const disk = () => {
  const factory = new IDBFactory();
  replace(globalThis, "indexedDB", factory);
  replace(globalThis, "IDBKeyRange", IDBKeyRange);
  return factory;
};

const makeEntry = (transaction: string, content?: string, basis?: string, id = "E-1"): Entry => ({
  ...write(id, transaction),
  ...(content ? { content } : {}),
  ...(basis ? { basis: { after: "TX-0", content: basis } } : {}),
});

const transactions = (entries: Entry[]) => entries.map((one) => one.request.transaction);

/**
 * A queue written down, then read back by the next page load: what was
 * removed is gone, an eviction's amendment landed with it, the rest is
 * whole, and so are the answers.
 */
export const reloadQueue = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  before.outboxStore.recordChange({ entries: [makeEntry("TX-1", "D-1"), makeEntry("TX-2"), makeEntry("TX-3", "D-3")] });
  // TX-1 is answered; TX-2, chained behind it, is handed its digest -- one change
  before.outboxStore.recordChange({ entries: [makeEntry("TX-2", undefined, "D-1")], removals: ["TX-1"] });
  before.outboxStore.recordAnswers(["TX-0", "TX-1"]);
  await before.flush();
  const { restoredOutbox } = await persistenceMechanism("W-1");
  return {
    entries: transactions(restoredOutbox.entries),
    amendedBasis: restoredOutbox.entries[0]?.basis?.content,
    whole: JSON.stringify(restoredOutbox.entries[1]) === JSON.stringify(makeEntry("TX-3", "D-3")),
    answeredTransactions: restoredOutbox.answeredTransactions,
  };
};

/**
 * Three transactions minted a millisecond apart -- the last two either side
 * of a hex digit rolling from `9` to `a` -- written down out of order, one
 * change each. Answers where each came back, by the order it was minted in.
 */
export const inMintOrder = async () => {
  disk();
  const mintedIds = [0x19_0000_0009, 0x19_0000_000a, 0x19_0000_000b].map((msecs) => v7({ msecs }));
  const before = await persistenceMechanism("W-1");
  for (const at of [2, 0, 1]) before.outboxStore.recordChange({ entries: [makeEntry(mintedIds[at]!)] });
  await before.flush();
  const { restoredOutbox } = await persistenceMechanism("W-1");
  return transactions(restoredOutbox.entries).map((transaction) => mintedIds.indexOf(transaction));
};

/**
 * Two workspaces on one origin, using the SAME transaction id and the same
 * bytes: neither reads the other's rows, answers or payloads, and `listWaitingWorkspaces`
 * names every workspace that still has rows -- and stops naming one once
 * they are gone.
 */
export const useTwoWorkspaces = async () => {
  disk();
  const one = await persistenceMechanism("W-1");
  const two = await persistenceMechanism("W-2");
  one.outboxStore.recordChange({ entries: [makeEntry("TX-1", undefined, undefined, "E-1")] });
  two.outboxStore.recordChange({ entries: [makeEntry("TX-1", undefined, undefined, "E-2")] });
  one.outboxStore.recordAnswers(["TX-A"]);
  two.outboxStore.recordAnswers(["TX-B"]);
  const digest = await two.bytes.put("only in W-2");
  await Promise.all([one.flush(), two.flush()]);
  const waitingWorkspaces = (await one.listWaitingWorkspaces()).sort();
  two.outboxStore.recordChange({ removals: ["TX-1"] });
  await two.flush();
  const again = await persistenceMechanism("W-1");
  return {
    entries: again.restoredOutbox.entries.map((entry) => (entry.request as { id: string }).id),
    answeredTransactions: again.restoredOutbox.answeredTransactions,
    othersBytes: await again.bytes.text(digest),
    waitingWorkspaces,
    waitingAfterDrain: await again.listWaitingWorkspaces(),
  };
};

/**
 * Two tabs on one workspace, each appending its own rows and one removing a
 * row the other wrote. Neither writes back a picture of the whole that
 * forgets the other's work.
 */
export const twoTabs = async () => {
  disk();
  const left = await persistenceMechanism("W-1");
  const right = await persistenceMechanism("W-1");
  left.outboxStore.recordChange({ entries: [makeEntry("TX-1")] });
  right.outboxStore.recordChange({ entries: [makeEntry("TX-2")] });
  await Promise.all([left.flush(), right.flush()]);
  right.outboxStore.recordChange({ removals: ["TX-1"] });
  left.outboxStore.recordChange({ entries: [makeEntry("TX-3")] });
  await Promise.all([left.flush(), right.flush()]);
  return transactions((await persistenceMechanism("W-1")).restoredOutbox.entries);
};

/**
 * One tab lands and takes out a save that another tab has made a second one
 * after, kept as its difference. The other tab hears nothing of it, and both
 * are closed: what the next visit reads of the second.
 */
export const letGoOfWhatAnotherTabNeeds = async () => {
  disk();
  const writing = await persistenceMechanism("W-1");
  const made = queue([], writing.outboxStore);
  const save = (transaction: string) =>
    ({ op: "write", id: "E-1", transaction, content_version: "V-1", content: { type: "text", content: "" }, draft: false }) as never;
  made.capture(save("TX-1"), await writing.bytes.put("start\n1\n"));
  await writing.flush();
  const landing = await persistenceMechanism("W-1");
  const picked = queue(landing.restoredOutbox.entries, landing.outboxStore);
  made.begin(save("TX-2"), made.makingOn("E-1", "V-1"));
  made.capture(save("TX-2"), await writing.bytes.put(encodeDelta("start\n1\n", "start\n1\n2\n")), "TX-1");
  await writing.flush();
  await landing.bytes.forget(picked.evict(["TX-1"], { landed: true }));
  const next = await persistenceMechanism("W-1");
  const left = queue(next.restoredOutbox.entries);
  const item = left.find("TX-2")!;
  return {
    text: await textOf(item, left, next.bytes).catch((reason: Error) => reason.message),
    follows: (item.request as Write).content_version,
    after: item.after,
  };
};

/** Text and binary payloads, stored under their sha256, read back by the next page load. */
export const bytesAcrossALoad = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  const text = await before.bytes.put("print('hi')");
  const binary = await before.bytes.put(new Uint8Array([0, 1, 255]));
  await before.flush();
  const after = await persistenceMechanism("W-1");
  return {
    isContentAddressed: text === (await digestOf("print('hi')")),
    text: await after.bytes.text(text),
    binary: [...((await after.bytes.read(binary)) ?? [])],
    missing: await after.bytes.read("NOT-STORED"),
  };
};

/**
 * `forget` in one tab, of a payload this tab's queue no longer names -- but
 * a row ANOTHER tab wrote still does. And of one nothing names, whose twin
 * (the same bytes, so the same digest) belongs to another workspace.
 */
export const forgetAcrossTabs = async () => {
  disk();
  const mine = await persistenceMechanism("W-1");
  const otherTab = await persistenceMechanism("W-1");
  const otherWorkspace = await persistenceMechanism("W-2");
  const digest = await mine.bytes.put("named by the other tab");
  const unnamedDigest = await mine.bytes.put("named by nobody");
  await otherWorkspace.bytes.put("named by nobody");
  await Promise.all([mine.flush(), otherWorkspace.flush()]);
  otherTab.outboxStore.recordChange({ entries: [makeEntry("TX-1", digest)] });
  await otherTab.flush();
  await mine.bytes.forget([digest, unnamedDigest]);
  return {
    namedPayload: await mine.bytes.text(digest),
    unnamedPayload: await mine.bytes.text(unnamedDigest),
    elsewhere: await otherWorkspace.bytes.text(unnamedDigest),
  };
};

/** IndexedDB `put`s throw `reason` while `isRefused` of their store says so. */
const failPuts = (reason: unknown, isRefused: (store: string) => boolean) => {
  const real = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof real>) {
    if (isRefused(this.name)) throw reason;
    return real.apply(this, args);
  };
  onTestFinished(() => {
    IDBObjectStore.prototype.put = real;
  });
};

/** The next IndexedDB `put` throws `reason`; every one after it works. */
const failNextPut = (reason: unknown) => {
  let left = 1;
  failPuts(reason, () => left-- > 0);
};

const reasons = {
  /**
   * What a browser throws is a `DOMException` by this name, which there IS
   * an `Error`. Under Vitest's jsdom it comes from another realm and is not,
   * so it is built here as the Error it is where the outbox runs.
   */
  "quota by name": () =>
    Object.assign(new Error("The operation failed."), { name: "QuotaExceededError" }),
  // what Firefox says, under a less helpful name
  "quota by message": () => new Error("Exceeded the quota for this origin"),
  other: () => new Error("the disk is on fire"),
  "not an error": () => "gone",
};

/**
 * One queue write the store refuses. Answers what the outbox then says, and
 * whether a pass at making room started without anybody asking for one.
 */
export const troubleWhen = async (reason: keyof typeof reasons) => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  failNextPut(reasons[reason]());
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-1")] });
  await outbox.flush();
  const swept = outbox.reclamation().phase === "sweeping";
  if (swept) await outbox.reclaim();
  return { ...outbox.readTrouble()!, swept };
};

/**
 * A write that fails, and two after it. The failure is said, and said
 * once; the chain goes on; the next write that lands pays the failed one
 * first, and only then is the trouble taken back.
 */
export const recoverFromFailure = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  let notifications = 0;
  outbox.watch(() => void (notifications += 1));
  failNextPut(new Error("the disk is on fire"));
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-1")] });
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-2")] });
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-3")] });
  await outbox.flush();
  return {
    after: outbox.readTrouble(),
    notifications,
    landedRows: transactions((await persistenceMechanism("W-1")).restoredOutbox.entries),
  };
};

/**
 * A write that fails and nothing after it: what the outbox says straight
 * away, and once its own retry has come round.
 */
export const recoverAlone = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1", { retryMs: 20 });
  failNextPut(new Error("the disk is on fire"));
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-1")] });
  await outbox.flush();
  const before = outbox.readTrouble()?.reason;
  await new Promise((wake) => setTimeout(wake, 80));
  await outbox.flush();
  return {
    before,
    after: outbox.readTrouble(),
    landedRows: transactions((await persistenceMechanism("W-1")).restoredOutbox.entries),
  };
};

/** A row whose write failed, evicted before it was retried: it stays gone. */
export const evictWhileOwed = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  failNextPut(new Error("the disk is on fire"));
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-1")] });
  outbox.outboxStore.recordChange({ entries: [makeEntry("TX-2")], removals: ["TX-1"] });
  await outbox.flush();
  return {
    after: outbox.readTrouble(),
    landedRows: transactions((await persistenceMechanism("W-1")).restoredOutbox.entries),
  };
};

/** What the next page load is handed, and the text stored under `digest`. */
const nextLoad = async (digest: string) => {
  const next = await persistenceMechanism("W-1");
  return { entries: transactions(next.restoredOutbox.entries), text: await next.bytes.text(digest) };
};

/** Queue one write as a client does: its row and its bytes in one breath. */
const type = async (outbox: Awaited<ReturnType<typeof persistenceMechanism>>, transaction: string, text: string) => {
  const digest = await digestOf(text);
  outbox.outboxStore.recordChange({ entries: [makeEntry(transaction, digest)] });
  await outbox.bytes.put(text, digest);
  return digest;
};

/**
 * A row, and its payload, which the store refuses: what reads back, what the
 * outbox says, and what a next page would find -- then, and once the retry
 * has come round.
 */
export const refusePayload = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1", { retryMs: 60 });
  let onFire = true;
  failPuts(new Error("the disk is on fire"), (store) => onFire && store === "bytes");
  const digest = await type(outbox, "TX-1", "typed");
  const read = await outbox.bytes.text(digest);
  await outbox.flush();
  const reason = outbox.readTrouble()?.reason;
  const atOnce = await nextLoad(digest);
  onFire = false;
  await tick(120);
  return { read, reason, nextLoad: atOnce, onceRetried: await nextLoad(digest) };
};

/**
 * Site data cleared while a page is open, with one write waiting since the
 * last visit and another to come: every connection is closed and the database is gone. What the page
 * can read, what it says, and what the next page finds.
 */
export const clearUnderThePage = async () => {
  const factory = disk();
  const open = factory.open.bind(factory);
  const requests: ReturnType<typeof open>[] = [];
  factory.open = (...given) => {
    const request = open(...given);
    requests.push(request);
    return request;
  };
  const lastVisit = await persistenceMechanism("W-1");
  const before = await type(lastVisit, "TX-1", "typed before");
  await lastVisit.flush();
  const outbox = await persistenceMechanism("W-1");
  for (const request of requests) request.result.close();
  await new Promise((resolve) => (factory.deleteDatabase("wsfs").onsuccess = resolve));
  const after = await type(outbox, "TX-2", "typed after");
  const read = [await outbox.bytes.text(before), await outbox.bytes.text(after)];
  await outbox.flush();
  const next = await persistenceMechanism("W-1");
  return {
    read,
    trouble: outbox.readTrouble(),
    entries: transactions(next.restoredOutbox.entries),
    texts: [await next.bytes.text(before), await next.bytes.text(after)],
  };
};

/**
 * Opening, when the disk will not have it. `missing`: no IndexedDB at all.
 * `newer`: a database a later build upgraded, met by this one. `blocked`:
 * another tab holding the database open at an older version and not letting
 * go. `silent`: a browser that never answers. One write is queued, read back
 * and let go of.
 */
export const openWhen = async (state: "missing" | "newer" | "blocked" | "silent") => {
  if (state === "missing") replace(globalThis, "indexedDB", undefined);
  else {
    const factory = disk();
    if (state === "silent") factory.open = () => ({}) as ReturnType<typeof factory.open>;
    else {
      const request = factory.open("wsfs", state === "newer" ? 3 : 1);
      await new Promise((resolve) => (request.onsuccess = resolve));
      if (state === "newer") request.result.close();
      else onTestFinished(() => request.result.close());
    }
  }
  const outbox = await persistenceMechanism("W-1", { patienceMs: 30 });
  const digest = await type(outbox, "TX-1", "typed");
  const read = await outbox.bytes.text(digest);
  const said = outbox.readTrouble()?.reason;
  const asksBeforeLeaving = [anythingUnsaved()];
  outbox.outboxStore.recordChange({ removals: ["TX-1"] });
  asksBeforeLeaving.push(anythingUnsaved());
  await outbox.bytes.forget([digest]);
  const forgotten = await outbox.bytes.text(digest).catch(() => undefined);
  // a VersionError's words are the browser's own
  return { read, reason: state === "newer" && said ? "VersionError" : said, asksBeforeLeaving, forgotten };
};

/** A browser whose first answer comes after the outbox has stopped waiting for it. */
export const openLate = async () => {
  const factory = disk();
  const open = factory.open.bind(factory);
  factory.open = (...given) => {
    const late = {} as { onupgradeneeded?: () => void; onsuccess?: () => void; result?: unknown };
    setTimeout(() => {
      const request = open(...given);
      const pass = (name: "onupgradeneeded" | "onsuccess") => () => {
        late.result = request.result;
        late[name]?.();
      };
      request.onupgradeneeded = pass("onupgradeneeded");
      request.onsuccess = pass("onsuccess");
    }, 60);
    return late as unknown as ReturnType<typeof open>;
  };
  const outbox = await persistenceMechanism("W-1", { patienceMs: 20, retryMs: 30 });
  const digest = await type(outbox, "TX-1", "typed");
  const before = outbox.readTrouble()?.reason;
  await tick(200);
  await outbox.flush();
  factory.open = open;
  return { before, after: outbox.readTrouble(), ...(await nextLoad(digest)) };
};

/**
 * A database written by the build before this one -- version 1, holding
 * only `queued` -- opened by this one. The upgrade adds the stores that are
 * missing and keeps the rows that were there.
 */
export const upgradeDatabase = async () => {
  const factory = disk();
  await new Promise<void>((resolve) => {
    const request = factory.open("wsfs", 1);
    request.onupgradeneeded = () =>
      request.result
        .createObjectStore("queued", { keyPath: "key" })
        .createIndex("workspace", "workspace", { unique: false })
        .objectStore.put({ key: "W-1:TX-1", workspace: "W-1", transaction: "TX-1", entry: makeEntry("TX-1") });
    request.onsuccess = () => (request.result.close(), resolve());
  });
  const outbox = await persistenceMechanism("W-1");
  outbox.outboxStore.recordAnswers(["TX-0"]);
  const digest = await outbox.bytes.put("after the upgrade");
  await outbox.flush();
  const after = await persistenceMechanism("W-1");
  return {
    entries: transactions(after.restoredOutbox.entries),
    answeredTransactions: after.restoredOutbox.answeredTransactions,
    bytes: await after.bytes.text(digest),
  };
};

/**
 * A page starting: a payload left behind by a tab that died between storing
 * bytes and writing the row that names them -- in ANOTHER workspace -- and
 * one a row still names. Answers whether a pass was under way before anybody
 * asked for one, what the page was told, whether the browser was asked to
 * keep the storage, what the startup sweep left, and what is told after
 * `unwatch`.
 */
export const startPage = async () => {
  const persistRequests: string[] = [];
  replace(navigator, "storage", {
    persisted: async () => false,
    persist: async () => (persistRequests.push("asked"), false),
  });
  disk();
  const earlier = await persistenceMechanism("W-2");
  const orphan = await earlier.bytes.put("stale");
  const digest = await earlier.bytes.put("still queued");
  earlier.outboxStore.recordChange({ entries: [makeEntry("TX-1", digest)] });
  await earlier.flush();
  // older than the sweep, by the clock it reads
  await tick(5);

  const notifications: { safe: boolean; phase: string; freed?: number }[] = [];
  const { database, unwatch } = await startPersistence("W-1", (issue, reclamation) =>
    notifications.push({ safe: issue === undefined, ...reclamation }),
  );
  // before anybody asks: the page's own pass is already under way
  const unaskedPhase = database.reclamation().phase;
  await database.reclaim();
  unwatch();
  await database.reclaim();
  const after = await persistenceMechanism("W-2");
  return {
    unaskedPhase,
    notifications,
    askedToPersist: persistRequests.length,
    orphan: await after.bytes.text(orphan),
    namedPayload: await after.bytes.text(digest),
  };
};

/** A page starting where there is no IndexedDB: what it has been told once it has started. */
export const startPageWithoutADisk = async () => {
  replace(globalThis, "indexedDB", undefined);
  const said: (string | undefined)[] = [];
  const { unwatch } = await startPersistence("W-1", (issue) => said.push(issue?.message));
  unwatch();
  return [...new Set(said)];
};

/**
 * A store the browser says is 99% full, written to: 64 queue changes, then
 * 63 answers, then one more. Answers what a pass had found after each.
 */
export const writeToFullStore = async () => {
  replace(navigator, "storage", { estimate: async () => ({ usage: 99, quota: 100 }) });
  disk();
  const outbox = await persistenceMechanism("W-1");
  const phase = async () => (await outbox.flush(), await tick(), outbox.reclamation().phase);
  for (let at = 0; at < 64; at += 1) outbox.outboxStore.recordChange({ entries: [makeEntry(`TX-${at}`)] });
  const afterQueueChanges = await phase();
  outbox.outboxStore.recordAnswers(Array.from({ length: 63 }, (_, at) => `TX-${at}`));
  const after63Answers = await phase();
  outbox.outboxStore.recordAnswers(["TX-63"]);
  const after64Answers = await phase();
  return { afterQueueChanges, after63Answers, after64Answers };
};

/**
 * Bytes handed to `put` without their digest, then `flush` -- before the
 * hashing has finished. Answers what was on disk when `flush` settled,
 * and once the `put` itself had.
 */
export const flushWhileHashing = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  const digest = await digestOf("still being hashed");
  const pendingPut = outbox.bytes.put("still being hashed");
  await outbox.flush();
  // read the moment `flush` settles: IndexedDB orders it before any later write
  const textWhenFlushed = await outbox.bytes.text(digest);
  await pendingPut;
  return { textWhenFlushed, once: await outbox.bytes.text(digest) };
};

/**
 * Reading bytes while they are still being stored -- a row captured, its
 * bytes on their way in, and a room asking for that version's text in the
 * same moment. Also behind other work on the store's line, as under load.
 */
export const readWhileStoring = async () => {
  disk();
  const mechanism = await persistenceMechanism("W-1");
  const digest = await digestOf("x = 1\n");
  // Something slow in front: a forget scans every row.
  void mechanism.bytes.forget(["NOTHING"]);
  const pendingPut = mechanism.bytes.put("x = 1\n", digest);
  const read = await mechanism.bytes.text(digest);
  await pendingPut;
  return { read };
};

/**
 * Two tabs holding the same text, so the same digest: one is told to forget
 * its bytes (its write was answered) and, before that runs, the other stores
 * the same bytes for a write of its own whose row is not written down yet.
 */
export const forgetRacingAnotherTab = async () => {
  disk();
  const left = await persistenceMechanism("W-1");
  const right = await persistenceMechanism("W-1");
  const text = "the same text in both tabs\n";
  const digest = await left.bytes.put(text);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const pendingForget = left.bytes.forget([digest]);
  await right.bytes.put(text, digest);
  await pendingForget;
  return { stillThere: (await right.bytes.text(digest)) === text };
};
