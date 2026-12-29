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
import { asBytes, digestOf } from "./bytes";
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

const makeEntry = (transaction: string, content?: string, basis?: string[], id = "E-1"): Entry => ({
  ...write(id, transaction),
  ...(content ? { content } : {}),
  ...(basis ? { basis } : {}),
});

type Outbox = Awaited<ReturnType<typeof persistenceMechanism>>;

/** Rows, and the bytes they name, in one breath. */
const keep = (outbox: Outbox, entries: Entry[], texts: Record<string, string>) => {
  outbox.outboxStore.recordChange({ entries });
  for (const [digest, text] of Object.entries(texts)) void outbox.bytes.put(text, digest);
};

/** The database as it is, whoever wrote it. */
const inDatabase = async <T>(work: (store: (name: string) => IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  const database = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open("wsfs");
    request.onsuccess = () => resolve(request.result);
  });
  const transaction = database.transaction(["queued", "bytes"], "readwrite");
  const request = work((name) => transaction.objectStore(name));
  return new Promise((resolve) => {
    transaction.oncomplete = () => (database.close(), resolve(request.result));
  });
};
const storedBytes = async () => (await inDatabase((store) => store("bytes").getAllKeys())).map(String);
/** Bytes that no row names, as an earlier version of the app could leave them. */
const leaveGarbage = (workspace: string, digest: string, text: string) =>
  inDatabase((store) => store("bytes").put({ key: `${workspace}:${digest}`, workspace, digest, bytes: asBytes(text) }));

const transactions = (entries: Entry[]) => entries.map((one) => one.request.transaction);

/**
 * A queue written down, then read back by the next page load: what was
 * removed is gone, what was made after it says that it landed, the rest is
 * whole, and so are the answers.
 */
export const reloadQueue = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  const rows = [makeEntry("TX-1", "D-1"), { ...makeEntry("TX-2", "D-2", ["D-1"]), after: "TX-1" }, makeEntry("TX-3", "D-3")];
  keep(before, rows, { "D-1": "one", "D-2": "two", "D-3": "three" });
  await before.flush();
  before.outboxStore.recordChange({ removals: ["TX-1"], landed: true });
  before.outboxStore.recordAnswers(["TX-0", "TX-1"]);
  await before.flush();
  const { restoredOutbox, bytes } = await persistenceMechanism("W-1");
  const [second, third] = restoredOutbox.entries;
  return {
    entries: transactions(restoredOutbox.entries),
    follows: (second!.request as Write).content_version,
    after: second!.after,
    basis: second!.basis,
    bytes: await Promise.all(["D-1", "D-2", "D-3"].map(bytes.text)),
    whole: JSON.stringify(third) === JSON.stringify(makeEntry("TX-3", "D-3")),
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
 * bytes: neither reads the other's rows, answers or payloads.
 */
export const useTwoWorkspaces = async () => {
  disk();
  const one = await persistenceMechanism("W-1");
  const two = await persistenceMechanism("W-2");
  keep(one, [makeEntry("TX-1", "D-1", undefined, "E-1")], { "D-1": "in both" });
  keep(two, [makeEntry("TX-1", "D-1", undefined, "E-2")], { "D-1": "in both" });
  one.outboxStore.recordAnswers(["TX-A"]);
  two.outboxStore.recordAnswers(["TX-B"]);
  await Promise.all([one.flush(), two.flush()]);
  two.outboxStore.recordChange({ removals: ["TX-1"] });
  await two.flush();
  const again = await persistenceMechanism("W-1");
  return {
    entries: again.restoredOutbox.entries.map((entry) => (entry.request as { id: string }).id),
    answeredTransactions: again.restoredOutbox.answeredTransactions,
    bytes: await again.bytes.text("D-1"),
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

const save = (transaction: string) =>
  ({ op: "write", id: "E-1", transaction, content_version: "V-1", content: { type: "text", content: "" }, draft: false }) as Write;

/** Each row that the next visit finds: what it says, the version it follows, and the row it was made after. */
const nextVisit = async () => {
  const { restoredOutbox, bytes } = await persistenceMechanism("W-1");
  const read = async (item: Entry) =>
    [item.request.transaction, await textOf(item, bytes).catch((reason: Error) => reason.name), (item.request as Write).content_version, item.after] as const;
  return Promise.all(restoredOutbox.entries.map(read));
};

/**
 * One tab lands and takes out a save that another tab has made a second one
 * after, kept as its difference; or makes only once the first is gone
 * (`isGoneBefore`). The other tab hears nothing of it, and both are closed: what
 * the next visit reads of the second.
 */
export const letGoOfWhatAnotherTabNeeds = async ({ isGoneBefore = false }: { isGoneBefore?: boolean } = {}) => {
  disk();
  const writing = await persistenceMechanism("W-1");
  const made = queue([], writing.outboxStore);
  made.capture(save("TX-1"), await writing.bytes.put("start\n1\n"));
  await writing.flush();
  const landing = await persistenceMechanism("W-1");
  const picked = queue(landing.restoredOutbox.entries, landing.outboxStore);
  const land = async () => (await landing.bytes.forget(picked.evict(["TX-1"], { landed: true })), landing.flush());
  if (isGoneBefore) await land();
  made.begin(save("TX-2"), made.makingOn("E-1", "V-1"));
  made.capture(save("TX-2"), await writing.bytes.put(encodeDelta("start\n1\n", "start\n1\n2\n")), [await digestOf("start\n1\n")]);
  await writing.flush();
  if (!isGoneBefore) await land();
  return (await nextVisit()).find(([transaction]) => transaction === "TX-2")!;
};

/**
 * One tab makes three saves, each kept as its difference from the one before. Another
 * finds them on the disk, lands the first and takes it out. Then the first tab hears of
 * that, and does the same. What the next visit finds.
 */
export const hearAfterAnotherTab = async () => {
  disk();
  const writing = await persistenceMechanism("W-1");
  const made = queue([], writing.outboxStore);
  const texts = ["start\n1\n", "start\n1\n2\n", "start\n1\n2\n3\n"];
  const pieces: string[] = [];
  for (const [n, text] of texts.entries()) {
    const request = save(`TX-${n + 1}`);
    made.begin(request, made.makingOn("E-1", "V-1"));
    const digest = await writing.bytes.put(n === 0 ? text : encodeDelta(texts[n - 1]!, text));
    made.capture(request, digest, n === 0 ? undefined : [...pieces]);
    pieces.push(digest);
  }
  await writing.flush();
  const landing = await persistenceMechanism("W-1");
  for (const [outbox, tab] of [[landing, queue(landing.restoredOutbox.entries, landing.outboxStore)], [writing, made]] as const) {
    await outbox.bytes.forget(tab.evict(["TX-1"], { landed: true }));
    await outbox.flush();
  }
  return nextVisit();
};

/** Text and binary payloads, stored under their sha256, read back by the next page load. */
export const bytesAcrossALoad = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  const text = await before.bytes.put("print('hi')");
  const binary = await before.bytes.put(new Uint8Array([0, 1, 255]));
  before.outboxStore.recordChange({ entries: [makeEntry("TX-1", text), makeEntry("TX-2", binary)] });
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
 * A row taken out in one tab, which named two payloads: one that a row of
 * ANOTHER tab names, and one that a row of another workspace does. What is stored then.
 */
export const takeOutWhatTwoName = async () => {
  disk();
  const mine = await persistenceMechanism("W-1");
  const otherTab = await persistenceMechanism("W-1");
  const otherWorkspace = await persistenceMechanism("W-2");
  keep(mine, [makeEntry("TX-1", "D-ALONE", ["D-SHARED"])], { "D-ALONE": "alone", "D-SHARED": "shared" });
  keep(otherTab, [makeEntry("TX-2", "D-SHARED")], { "D-SHARED": "shared" });
  keep(otherWorkspace, [makeEntry("TX-3", "D-ALONE")], { "D-ALONE": "alone" });
  await Promise.all([mine.flush(), otherTab.flush(), otherWorkspace.flush()]);
  mine.outboxStore.recordChange({ removals: ["TX-1"] });
  await mine.flush();
  return storedBytes();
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
const type = async (outbox: Outbox, transaction: string, text: string) => {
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
      const request = factory.open("wsfs", state === "newer" ? 4 : 1);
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
    const late = {} as { onupgradeneeded?: () => void; onsuccess?: () => void; result?: unknown; transaction?: unknown };
    setTimeout(() => {
      const request = open(...given);
      const pass = (name: "onupgradeneeded" | "onsuccess") => () => {
        Object.assign(late, { result: request.result, transaction: request.transaction });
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
  const digest = await type(outbox, "TX-2", "after the upgrade");
  await outbox.flush();
  const after = await persistenceMechanism("W-1");
  return {
    entries: transactions(after.restoredOutbox.entries),
    answeredTransactions: after.restoredOutbox.answeredTransactions,
    bytes: await after.bytes.text(digest),
  };
};

/**
 * Rows as version 2 wrote them, in four workspaces: three that wait; the first gone, so
 * the second has its bytes; the second gone too, while it was a difference; and the
 * third alone, with nothing. What each reads as once this version has opened them.
 */
export const upgradeRows = async () => {
  const factory = disk();
  const [one, two, three] = ["one\n", encodeDelta("one\n", "one\ntwo\n"), encodeDelta("one\ntwo\n", "one\ntwo\nthree\n")];
  const makeRow = (nth: number, basis?: object) => ({ ...makeEntry(`TX-${nth}`, `D-${nth}`), request: { ...save(`TX-${nth}`), content: null }, ...(basis ? { basis } : {}) });
  const waiting = {
    "W-1": [makeRow(1), makeRow(2, { after: "TX-1" }), makeRow(3, { after: "TX-2" })],
    "W-2": [makeRow(2, { after: "TX-1", content: "D-1" }), makeRow(3, { after: "TX-2" })],
    "W-3": [makeRow(3, { after: "TX-2", content: "D-1", through: ["D-2"] })],
    "W-4": [makeRow(3, { after: "TX-2" })],
  };
  await new Promise<void>((resolve) => {
    const request = factory.open("wsfs", 2);
    request.onupgradeneeded = () => {
      const [queued, , bytes] = ["queued", "answers", "bytes"].map((name) => {
        const store = request.result.createObjectStore(name, { keyPath: "key" });
        store.createIndex("workspace", "workspace", { unique: false });
        return store;
      });
      for (const [workspace, entries] of Object.entries(waiting)) {
        for (const entry of entries) queued!.put({ key: `${workspace}:${entry.request.transaction}`, workspace, transaction: entry.request.transaction, entry });
        for (const [nth, text] of [one, two, three].entries())
          bytes!.put({ key: `${workspace}:D-${nth + 1}`, workspace, digest: `D-${nth + 1}`, bytes: asBytes(text!), at: 1 });
      }
    };
    request.onsuccess = () => (request.result.close(), resolve());
  });
  const read: Record<string, string[]> = {};
  for (const workspace of Object.keys(waiting)) {
    const { restoredOutbox, bytes } = await persistenceMechanism(workspace);
    read[workspace] = await Promise.all(restoredOutbox.entries.map((entry) => textOf(entry, bytes).catch((reason: Error) => reason.name)));
  }
  return read;
};

/**
 * A page starting: a payload that an earlier version of the app left with no
 * row that names it -- in ANOTHER workspace -- and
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
  const digest = await type(earlier, "TX-1", "still queued");
  await earlier.flush();
  await leaveGarbage("W-2", "D-STALE", "stale");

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
    isGarbageThere: (await storedBytes()).includes("W-2:D-STALE"),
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
 * Reading bytes while they are still being stored -- a row captured, its
 * bytes on their way in, and a room asking for that version's text in the
 * same moment. Also behind other work on the store's line, as under load.
 */
export const readWhileStoring = async () => {
  disk();
  const mechanism = await persistenceMechanism("W-1");
  const digest = await digestOf("x = 1\n");
  // Something slow in front: what takes a row out reads every row.
  mechanism.outboxStore.recordChange({ removals: ["TX-0"] });
  const pendingPut = mechanism.bytes.put("x = 1\n", digest);
  const read = await mechanism.bytes.text(digest);
  await pendingPut;
  return { read };
};

/**
 * Two tabs holding the same text, so the same digest. One deletes the bytes on the disk:
 * with its row, which has been answered, or in a sweep that finds them named by nobody.
 * As it does, the other writes a row that names them. What that one says on the next visit.
 */
export const writeAsAnotherTabDeletes = async (how: "takes out a row" | "sweeps") => {
  disk();
  const left = await persistenceMechanism("W-1");
  const right = await persistenceMechanism("W-1");
  const text = "the same text in both tabs\n";
  const digest = await digestOf(text);
  if (how === "sweeps") await leaveGarbage("W-1", digest, text);
  else await type(left, "TX-1", text);
  await left.flush();
  const deleting = how === "sweeps" ? left.reclaim() : (left.outboxStore.recordChange({ removals: ["TX-1"] }), left.flush());
  await type(right, "TX-2", text);
  await Promise.all([deleting, right.flush()]);
  return { text: (await nextLoad(digest)).text };
};
