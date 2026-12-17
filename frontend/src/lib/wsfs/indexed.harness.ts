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
import type { Entry } from "./outbox";

type Says = "yes" | "no" | "nothing" | "throws";

const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

/** Put `value` where `name` was on `on`, and put the original back after the test. */
const replacing = (on: object, name: string, value: unknown) => {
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
  replacing(
    navigator,
    "storage",
    says === "nothing" ? undefined : { persisted: answer, persist: answer },
  );
};

export const evictableWhen = (persisted: Says) => (storage(persisted), evictable());

export const persistedWhen = (granted: Says) => (storage(granted), requestPersistence());

/** An empty IndexedDB of this test's own, where the module looks for one. */
const disk = () => {
  const factory = new IDBFactory();
  replacing(globalThis, "indexedDB", factory);
  replacing(globalThis, "IDBKeyRange", IDBKeyRange);
  return factory;
};

const held = (transaction: string, content?: string, basis?: string, id = "E-1"): Entry => ({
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
export const reloaded = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  before.kept.moved({ written: [held("TX-1", "D-1"), held("TX-2"), held("TX-3", "D-3")] });
  // TX-1 is answered; TX-2, chained behind it, is handed its digest -- one change
  before.kept.moved({ written: [held("TX-2", undefined, "D-1")], gone: ["TX-1"] });
  before.kept.answered(["TX-0", "TX-1"]);
  await before.flushed();
  const { restored } = await persistenceMechanism("W-1");
  return {
    entries: transactions(restored.entries),
    amended: restored.entries[0]?.basis?.content,
    whole: JSON.stringify(restored.entries[1]) === JSON.stringify(held("TX-3", "D-3")),
    recorded: restored.recorded,
  };
};

/**
 * Three transactions minted a millisecond apart -- the last two either side
 * of a hex digit rolling from `9` to `a` -- written down out of order, one
 * change each. Answers where each came back, by the order it was minted in.
 */
export const inMintOrder = async () => {
  disk();
  const minted = [0x19_0000_0009, 0x19_0000_000a, 0x19_0000_000b].map((msecs) => v7({ msecs }));
  const before = await persistenceMechanism("W-1");
  for (const at of [2, 0, 1]) before.kept.moved({ written: [held(minted[at]!)] });
  await before.flushed();
  const { restored } = await persistenceMechanism("W-1");
  return transactions(restored.entries).map((transaction) => minted.indexOf(transaction));
};

/**
 * Two workspaces on one origin, using the SAME transaction id and the same
 * bytes: neither reads the other's rows, answers or payloads, and `waiting`
 * names every workspace that still has rows -- and stops naming one once
 * they are gone.
 */
export const scoped = async () => {
  disk();
  const one = await persistenceMechanism("W-1");
  const two = await persistenceMechanism("W-2");
  one.kept.moved({ written: [held("TX-1", undefined, undefined, "E-1")] });
  two.kept.moved({ written: [held("TX-1", undefined, undefined, "E-2")] });
  one.kept.answered(["TX-A"]);
  two.kept.answered(["TX-B"]);
  const digest = await two.bytes.put("only in W-2");
  await Promise.all([one.flushed(), two.flushed()]);
  const waiting = (await one.waiting()).sort();
  two.kept.moved({ gone: ["TX-1"] });
  await two.flushed();
  const again = await persistenceMechanism("W-1");
  return {
    entries: again.restored.entries.map((entry) => (entry.request as { id: string }).id),
    recorded: again.restored.recorded,
    othersBytes: await again.bytes.text(digest),
    waiting,
    drained: await again.waiting(),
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
  left.kept.moved({ written: [held("TX-1")] });
  right.kept.moved({ written: [held("TX-2")] });
  await Promise.all([left.flushed(), right.flushed()]);
  right.kept.moved({ gone: ["TX-1"] });
  left.kept.moved({ written: [held("TX-3")] });
  await Promise.all([left.flushed(), right.flushed()]);
  return transactions((await persistenceMechanism("W-1")).restored.entries);
};

/** Text and binary payloads, stored under their sha256, read back by the next page load. */
export const bytesAcrossALoad = async () => {
  disk();
  const before = await persistenceMechanism("W-1");
  const text = await before.bytes.put("print('hi')");
  const binary = await before.bytes.put(new Uint8Array([0, 1, 255]));
  const after = await persistenceMechanism("W-1");
  return {
    named: text === (await digestOf("print('hi')")),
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
export const forgetting = async () => {
  disk();
  const mine = await persistenceMechanism("W-1");
  const otherTab = await persistenceMechanism("W-1");
  const otherWorkspace = await persistenceMechanism("W-2");
  const digest = await mine.bytes.put("named by the other tab");
  const unnamed = await mine.bytes.put("named by nobody");
  await otherWorkspace.bytes.put("named by nobody");
  otherTab.kept.moved({ written: [held("TX-1", digest)] });
  await otherTab.flushed();
  await mine.bytes.forget([digest, unnamed]);
  return {
    named: await mine.bytes.text(digest),
    unnamed: await mine.bytes.text(unnamed),
    elsewhere: await otherWorkspace.bytes.text(unnamed),
  };
};

/** The next IndexedDB `put` throws `reason`; every one after it works. */
const failingOnce = (reason: unknown) => {
  const real = IDBObjectStore.prototype.put;
  let left = 1;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<typeof real>) {
    if (left-- > 0) throw reason;
    return real.apply(this, args);
  };
  onTestFinished(() => {
    IDBObjectStore.prototype.put = real;
  });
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
  failingOnce(reasons[reason]());
  outbox.kept.moved({ written: [held("TX-1")] });
  await outbox.flushed();
  const swept = outbox.reclamation().phase === "sweeping";
  if (swept) await outbox.reclaim();
  return { ...outbox.faltering()!, swept };
};

/**
 * A write that fails, and two after it. The failure is said, and said
 * once; the chain goes on; the next write that lands pays the failed one
 * first, and only then is the trouble taken back.
 */
export const recovering = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  let notifications = 0;
  outbox.watch(() => void (notifications += 1));
  failingOnce(new Error("the disk is on fire"));
  outbox.kept.moved({ written: [held("TX-1")] });
  outbox.kept.moved({ written: [held("TX-2")] });
  outbox.kept.moved({ written: [held("TX-3")] });
  await outbox.flushed();
  return {
    after: outbox.faltering(),
    told: notifications,
    landed: transactions((await persistenceMechanism("W-1")).restored.entries),
  };
};

/**
 * A write that fails and nothing after it: what the outbox says straight
 * away, and once its own retry has come round.
 */
export const recoveringAlone = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1", { retryMs: 20 });
  failingOnce(new Error("the disk is on fire"));
  outbox.kept.moved({ written: [held("TX-1")] });
  await outbox.flushed();
  const before = outbox.faltering()?.message;
  await new Promise((wake) => setTimeout(wake, 80));
  await outbox.flushed();
  return {
    before,
    after: outbox.faltering(),
    landed: transactions((await persistenceMechanism("W-1")).restored.entries),
  };
};

/** A row whose write failed, evicted before it was retried: it stays gone. */
export const evictedWhileOwed = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  failingOnce(new Error("the disk is on fire"));
  outbox.kept.moved({ written: [held("TX-1")] });
  outbox.kept.moved({ written: [held("TX-2")], gone: ["TX-1"] });
  await outbox.flushed();
  return {
    after: outbox.faltering(),
    landed: transactions((await persistenceMechanism("W-1")).restored.entries),
  };
};

/** A payload the store refuses: what its `put` answers, and what the outbox says. */
export const payloadRefused = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  failingOnce(new Error("the disk is on fire"));
  const storeResult = await outbox.bytes.put("lost", "D-1").then(
    () => "stored",
    (reason: Error) => `refused: ${reason.message}`,
  );
  return { stored: storeResult, message: outbox.faltering()?.message };
};

const prefixed = (reason: unknown) =>
  reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);

/**
 * Opening, when it cannot be done. `missing`: no IndexedDB at all. `newer`:
 * a database a later build upgraded, met by this one. `blocked`: another tab
 * holding the database open at an older version and not letting go.
 */
export const refusedWhen = async (state: "missing" | "newer" | "blocked") => {
  if (state === "missing") replacing(globalThis, "indexedDB", undefined);
  else {
    const factory = disk();
    const old = await new Promise<IDBDatabase>((done) => {
      const request = factory.open("wsfs", state === "newer" ? 3 : 1);
      request.onsuccess = () => done(request.result);
    });
    if (state === "newer") old.close();
    else onTestFinished(() => old.close());
  }
  return persistenceMechanism("W-1").then(() => "opened", prefixed);
};

/**
 * A database written by the build before this one -- version 1, holding
 * only `queued` -- opened by this one. The upgrade adds the stores that are
 * missing and keeps the rows that were there.
 */
export const upgraded = async () => {
  const factory = disk();
  await new Promise<void>((done) => {
    const request = factory.open("wsfs", 1);
    request.onupgradeneeded = () =>
      request.result
        .createObjectStore("queued", { keyPath: "key" })
        .createIndex("workspace", "workspace", { unique: false })
        .objectStore.put({ key: "W-1:TX-1", workspace: "W-1", transaction: "TX-1", entry: held("TX-1") });
    request.onsuccess = () => (request.result.close(), done());
  });
  const outbox = await persistenceMechanism("W-1");
  outbox.kept.answered(["TX-0"]);
  const digest = await outbox.bytes.put("after the upgrade");
  const after = await persistenceMechanism("W-1");
  return {
    entries: transactions(after.restored.entries),
    recorded: after.restored.recorded,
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
export const started = async () => {
  const persisting: string[] = [];
  replacing(navigator, "storage", {
    persisted: async () => false,
    persist: async () => (persisting.push("asked"), false),
  });
  disk();
  const earlier = await persistenceMechanism("W-2");
  const orphan = await earlier.bytes.put("stale");
  const digest = await earlier.bytes.put("still queued");
  earlier.kept.moved({ written: [held("TX-1", digest)] });
  await earlier.flushed();
  // older than the sweep, by the clock it reads
  await tick(5);

  const heard: { safe: boolean; phase: string; freed?: number }[] = [];
  const { database, unwatch } = await startPersistence("W-1", (issue, reclaiming) =>
    heard.push({ safe: issue === undefined, ...reclaiming }),
  );
  // before anybody asks: the page's own pass is already under way
  const unasked = database.reclamation().phase;
  await database.reclaim();
  unwatch();
  await database.reclaim();
  const after = await persistenceMechanism("W-2");
  return {
    unasked,
    heard,
    askedToPersist: persisting.length,
    orphan: await after.bytes.text(orphan),
    named: await after.bytes.text(digest),
  };
};

/**
 * A store the browser says is 99% full, written to: 64 queue changes, then
 * 63 answers, then one more. Answers what a pass had found after each.
 */
export const measured = async () => {
  replacing(navigator, "storage", { estimate: async () => ({ usage: 99, quota: 100 }) });
  disk();
  const outbox = await persistenceMechanism("W-1");
  const phase = async () => (await outbox.flushed(), await tick(), outbox.reclamation().phase);
  for (let at = 0; at < 64; at += 1) outbox.kept.moved({ written: [held(`TX-${at}`)] });
  const moved = await phase();
  outbox.kept.answered(Array.from({ length: 63 }, (_, at) => `TX-${at}`));
  const answered63 = await phase();
  outbox.kept.answered(["TX-63"]);
  const answered64 = await phase();
  return { moved, answered63, answered64 };
};

/**
 * Bytes handed to `put` without their digest, then `flushed` -- before the
 * hashing has finished. Answers what was on disk when `flushed` settled,
 * and once the `put` itself had.
 */
export const flushedWhileHashing = async () => {
  disk();
  const outbox = await persistenceMechanism("W-1");
  const digest = await digestOf("still being hashed");
  const storing = outbox.bytes.put("still being hashed");
  await outbox.flushed();
  // read the moment `flushed` settles: IndexedDB orders it before any later write
  const whenFlushed = await outbox.bytes.text(digest);
  await storing;
  return { whenFlushed, once: await outbox.bytes.text(digest) };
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
  const storing = mechanism.bytes.put("x = 1\n", digest);
  const read = await mechanism.bytes.text(digest);
  await storing;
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
  await new Promise((done) => setTimeout(done, 5));
  const forgetting = left.bytes.forget([digest]);
  await right.bytes.put(text, digest);
  await forgetting;
  return { stillThere: (await right.bytes.text(digest)) === text };
};
