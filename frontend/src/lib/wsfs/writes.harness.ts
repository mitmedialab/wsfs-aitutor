/**
 * What `writes.ts`'s tests call: a pump with the wire held open, so what it
 * chose to send can be inspected. Imported by `writes.ts` as a type only.
 */
import { expect, vi } from "vitest";
import { inMemory, type Store } from "./bytes";
import { UNSOUND, type Id, type Response, type SubmittedRequest, type Write } from "./contract";
import { queue as makeQueue } from "./outbox";
import { pump, type Wiring } from "./writes";

const ENTRY = "ENTRY-1" as Id;

const makeWrite = (transaction: string, content: string, seenVersion = "V-1"): Write =>
  ({
    op: "write",
    transaction,
    id: ENTRY,
    content_version: seenVersion,
    content: { type: "text", content },
    draft: false,
  }) as never;

const settle = (ms = 40) => new Promise((wake) => setTimeout(wake, ms));

const APPLIED: Response = { rejected: false, draft: false };

const rigPump = (more: Partial<Wiring> & { answer?: (request: SubmittedRequest) => Promise<Response> } = {}) => {
  const queue = makeQueue();
  const wire: SubmittedRequest[] = [];
  const counts = { announcements: 0, unsound: 0 };
  const rememberedVersions: string[] = [];
  const lostTransactions: string[] = [];
  const flight = pump({
    queue,
    bytes: inMemory(),
    send: async (request) => {
      wire.push(request);
      return more.answer ? more.answer(request) : APPLIED;
    },
    announce: () => void (counts.announcements += 1),
    remember: (version) => void rememberedVersions.push(version),
    token: () => "V-1",
    unsound: () => void (counts.unsound += 1),
    onLoss: (entries) => void lostTransactions.push(...entries.map((one) => one.transaction)),
    ...more,
  });
  const listQueued = () => queue.entries().map((item) => item.request.transaction);
  return { queue, wire, flight, counts, rememberedVersions, lostTransactions, listQueued };
};

const write = (rig: ReturnType<typeof rigPump>, transaction: string, content: string) =>
  rig.flight.write(ENTRY, makeWrite(transaction, content), content, "text/plain");

export const waitsForCreate = async () => {
  let finishCreate: () => void = () => {};
  const pendingCreate = new Promise<void>((resolve) => (finishCreate = resolve));
  const rig = rigPump({ findBarrier: () => pendingCreate });
  void write(rig, "TX-1", "typed");
  await settle();
  const sendsWhileCreating = rig.wire.length;
  finishCreate();
  await settle();
  return { sendsWhileCreating, sendsAfterCreate: rig.wire.length, sentTransaction: rig.wire[0]?.transaction };
};

export const heldBackIsKept = async () => {
  const never = new Promise<void>(() => {}); // a create that never answers
  const rig = rigPump({ findBarrier: () => never });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sends: rig.wire.length, queuedTransactions: rig.listQueued() };
};

export const refusedCreateStillDrains = async () => {
  const refusal = Promise.reject(new Error("create refused"));
  refusal.catch(() => undefined); // the barrier folds this away; keep node quiet
  const rig = rigPump({ findBarrier: () => refusal });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sends: rig.wire.length };
};

export const noBarrierNoDelay = async () => {
  const rig = rigPump({ findBarrier: () => undefined });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sends: rig.wire.length };
};

/** Long enough that the edit script to the next is smaller than the next. */
const FIRST = "# long enough that a delta is the smaller\n";

export const chainOfTwo = async () => {
  let release: () => void = () => {};
  const first = new Promise<void>((go) => (release = go));
  const rig = rigPump({
    answer: async (request) => {
      if (request.transaction === "TX-1") await first;
      return APPLIED;
    },
  });
  const one = write(rig, "TX-1", FIRST);
  const two = write(rig, "TX-2", `${FIRST}print(2)\n`);
  await settle();
  const beforeFirstAnswer = rig.wire.map((one) => one.transaction);
  const storedAsDelta = rig.queue.find("TX-2")?.basis?.after === "TX-1";
  release();
  await Promise.all([one, two]);
  return {
    beforeFirstAnswer,
    wire: rig.wire.map((request) => {
      const write = request as Write & { predecessor: string | null };
      return {
        transaction: write.transaction,
        against: write.content_version,
        predecessor: write.predecessor,
        text: (write.content as { content: string }).content,
      };
    }),
    storedAsDelta,
    rememberedVersions: rig.rememberedVersions,
  };
};

/**
 * Two saves made on "V-1", and somebody else's stored before both have gone:
 * the version each says it follows, to a server that judges as the real one
 * does, and what the file ends at.
 */
export const followAcrossTheirs = async (stored: "before the first" | "after the first" | "between a send and its retry") => {
  let head = "V-1";
  let isAway = stored === "between a send and its retry";
  const theirs = () => (head = "V-THEIRS");
  const rig = rigPump({
    token: () => head as never,
    retry: { minMs: 10, maxMs: 40 },
    answer: async (request) => {
      if (isAway) {
        isAway = false;
        theirs();
        throw new Error("turned away");
      }
      if (stored === "before the first") theirs();
      const { transaction, content_version } = request as Write;
      if (content_version !== head) return { rejected: true, reason: "content was already updated", version: head as never };
      head = transaction;
      // The stream brings both before the second leaves.
      if (stored === "after the first") {
        rig.queue.evict([transaction]);
        theirs();
      }
      return APPLIED;
    },
  });
  const saves = [["TX-1", "a"], ["TX-2", "ab"]].map(([transaction, text]) =>
    rig.flight.write(ENTRY, makeWrite(transaction!, text!, "V-1"), text!, "text/plain").catch(() => undefined),
  );
  await Promise.all(saves);
  await settle(120);
  rig.flight.stop();
  return { followed: rig.wire.map((request) => `${request.transaction} after ${(request as Write).content_version}`), file: head };
};

const ANSWERS: Record<string, Response> = {
  applied: APPLIED,
  draft: { rejected: false, draft: true },
  refused: { rejected: true, reason: "conflict" },
  unsound: { rejected: true, reason: UNSOUND },
};

export const answerWith = async (answer: keyof typeof ANSWERS) => {
  const rig = rigPump({ answer: async () => ANSWERS[answer]! });
  const response = await write(rig, "TX-1", "typed");
  await settle();
  return {
    caller: response.rejected ? "refused" : response.draft ? "draft" : "applied",
    queuedTransactions: rig.listQueued(),
    announcements: rig.counts.announcements,
    unsound: rig.counts.unsound,
  };
};

export const sendFails = async () => {
  const rig = rigPump({
    answer: async () => {
      throw new Error("offline");
    },
  });
  const one = write(rig, "TX-1", "a").catch((reason: Error) => reason.message);
  void write(rig, "TX-2", "ab").catch(() => undefined);
  const caller = await one;
  await settle();
  return { caller, queuedTransactions: rig.listQueued(), sentTransactions: rig.wire.map((one) => one.transaction) };
};

export const storeRefuses = async () => {
  const refusingStore: Store = {
    ...inMemory(),
    put: async () => {
      throw new Error("quota");
    },
  };
  const rig = rigPump({ bytes: refusingStore });
  const caller = await write(rig, "TX-1", "typed").catch((reason: Error) => reason.message);
  await settle();
  return { caller, queuedTransactions: rig.listQueued(), sends: rig.wire.length };
};

/**
 * Two writes, the second kept as its difference from the first, and a disk
 * that is full for a moment just as the second is to be stored whole: every
 * text that went, and what was given up.
 */
export const diskFullOnTheWayOut = async () => {
  const bytes = inMemory();
  let puts = 0;
  const fullOnce: Store = {
    ...bytes,
    put: async (content, at) => {
      if ((puts += 1) === 3) throw new Error("quota");
      return bytes.put(content, at);
    },
  };
  const rig = rigPump({ bytes: fullOnce, retry: { minMs: 10, maxMs: 40 } });
  const first = write(rig, "TX-1", FIRST);
  const second = write(rig, "TX-2", `${FIRST}print(2)\n`).catch((reason: Error) => reason.message);
  await first;
  const caller = await second;
  await settle(200);
  rig.flight.stop();
  return {
    caller,
    sent: rig.wire.map((request) => ((request as Write).content as { content: string }).content),
    lostTransactions: rig.lostTransactions,
  };
};

export const loseBytesOnTheWayOut = async () => {
  const bytes = inMemory();
  // the bytes are stored, then gone -- a browser clearing the store, say -- before the send
  const forgetful: Store = {
    ...bytes,
    put: async (content, at) => {
      const digest = await bytes.put(content, at);
      await bytes.forget([digest]);
      return digest;
    },
  };
  const rig = rigPump({ bytes: forgetful });
  const caller = await write(rig, "TX-1", "typed").catch((reason: Error) => reason.name);
  await settle();
  return { lostTransactions: rig.lostTransactions, caller, queuedTransactions: rig.listQueued() };
};

/**
 * A send that fails twice and then lands, with nobody writing again: how
 * many times it went, what the caller heard, and whether it kept going
 * after it landed.
 */
export const retryAlone = async () => {
  let failures = 2;
  const rig = rigPump({
    retry: { minMs: 10, maxMs: 40 },
    answer: async () => {
      if (failures-- > 0) throw new Error("turned away");
      return APPLIED;
    },
  });
  const caller = await write(rig, "TX-1", "typed").then(
    () => "landed",
    (reason: Error) => reason.message,
  );
  await settle(300);
  const sentByThen = rig.wire.length;
  await settle(200);
  rig.flight.stop();
  return { caller, sends: sentByThen, sendsAfterLanding: rig.wire.length - sentByThen, queuedTransactions: rig.listQueued() };
};

/** Stopped while a retry is waiting: it never goes. */
export const stopWhileWaiting = async () => {
  const rig = rigPump({
    retry: { minMs: 20, maxMs: 40 },
    answer: async () => {
      throw new Error("turned away");
    },
  });
  await write(rig, "TX-1", "typed").catch(() => undefined);
  rig.flight.stop();
  await settle(200);
  return { sends: rig.wire.length };
};

/** A refusal is an answer: nothing is retried. */
export const refusedIsNotRetried = async () => {
  const rig = rigPump({
    retry: { minMs: 10, maxMs: 40 },
    answer: async () => ({ rejected: true, reason: "stale" }),
  });
  await write(rig, "TX-1", "typed");
  await settle(200);
  rig.flight.stop();
  return { sends: rig.wire.length };
};

/**
 * A row this page picked up rather than queued -- another tab's write, live
 * and pumped by that tab -- is not chained behind: ours is stored whole, so
 * it never depends on bytes only the other tab will make whole.
 */
export const adoptedTailIsNotChained = async () => {
  const bytes = inMemory();
  const queue = makeQueue();
  const theirs = await bytes.put(FIRST);
  queue.capture(makeWrite("THEIRS", FIRST), theirs);
  const flight = pump({
    queue,
    bytes,
    send: () => new Promise<Response>(() => {}), // the wire never answers: everything stays queued
    announce: () => {},
    remember: () => {},
    token: () => "V-1",
    unsound: () => {},
    onLoss: () => {},
  });
  void flight.write(ENTRY, makeWrite("OURS-1", `${FIRST}print(1)\n`), `${FIRST}print(1)\n`, "text/plain");
  void flight.write(ENTRY, makeWrite("OURS-2", `${FIRST}print(1)\nprint(2)\n`), `${FIRST}print(1)\nprint(2)\n`, "text/plain");
  await vi.waitFor(() => expect(queue.find("OURS-2")).toBeDefined());
  flight.stop();
  return {
    behindTheirs: queue.find("OURS-1")?.basis?.after ?? "whole",
    behindOurs: queue.find("OURS-2")?.basis?.after ?? "whole",
  };
};
