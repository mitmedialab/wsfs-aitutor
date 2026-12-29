/**
 * What `writes.ts`'s tests call: a pump with the wire held open, so what it
 * chose to send can be inspected. Imported by `writes.ts` as a type only.
 */
import { expect, vi } from "vitest";
import { inMemory, type Store } from "./bytes";
import { UNSOUND, type Id, type Response, type SubmittedRequest, type Write } from "./contract";
import { queue as makeQueue, textOf } from "./outbox";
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
  const lostTransactions: string[] = [];
  const flight = pump({
    queue,
    bytes: inMemory(),
    send: async (request) => {
      wire.push(request);
      return more.answer ? more.answer(request) : APPLIED;
    },
    announce: () => void (counts.announcements += 1),
    token: () => "V-1",
    unsound: () => void (counts.unsound += 1),
    onLoss: (entries) => void lostTransactions.push(...entries.map((one) => one.transaction)),
    ...more,
  });
  const listQueued = () => queue.entries().map((item) => item.request.transaction);
  return { queue, wire, flight, counts, lostTransactions, listQueued };
};

/** Made from what the file is shown to say, as `writeEntry` makes one. */
const write = (rig: ReturnType<typeof rigPump>, transaction: string, content: string) => {
  const request = makeWrite(transaction, content);
  rig.queue.begin(request, rig.queue.makingOn(ENTRY, "V-1"));
  return rig.flight.write(ENTRY, request, content);
};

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
  const storedAsDelta = rig.queue.find("TX-2")?.basis?.[0] === rig.queue.find("TX-1")?.content;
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
        rig.queue.evict([transaction], { landed: true });
        theirs();
      }
      return APPLIED;
    },
  });
  const saves = [["TX-1", "a"], ["TX-2", "ab"]].map(([transaction, text]) =>
    write(rig, transaction!, text!).catch(() => undefined),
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
 * that doesn't answer the first time it is asked for that difference: every
 * text that went, and what was given up.
 */
export const diskBusyOnTheWayOut = async () => {
  const bytes = inMemory();
  let puts = 0;
  let busyWith: string | undefined;
  const busyOnce: Store = {
    ...bytes,
    put: async (content, at) => {
      if ((puts += 1) === 2) busyWith = at;
      return bytes.put(content, at);
    },
    text: async (digest) => {
      if (digest !== busyWith) return bytes.text(digest);
      busyWith = undefined;
      throw new Error("busy");
    },
  };
  const rig = rigPump({ bytes: busyOnce, retry: { minMs: 10, maxMs: 40 } });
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
 * Two writes behind a row that this page picked up rather than queued, another
 * tab's: of how many other pieces each is made, and what the last says once
 * those in front of it have gone.
 */
export const chainBehindTheirs = async () => {
  const bytes = inMemory();
  const queue = makeQueue();
  const theirs = await bytes.put(FIRST);
  queue.capture(makeWrite("THEIRS", FIRST), theirs);
  const flight = pump({
    queue,
    bytes,
    send: () => new Promise<Response>(() => {}), // the wire never answers: everything stays queued
    announce: () => {},
    token: () => "V-1",
    unsound: () => {},
    onLoss: () => {},
  });
  void flight.write(ENTRY, makeWrite("OURS-1", `${FIRST}print(1)\n`), `${FIRST}print(1)\n`);
  void flight.write(ENTRY, makeWrite("OURS-2", `${FIRST}print(1)\nprint(2)\n`), `${FIRST}print(1)\nprint(2)\n`);
  await vi.waitFor(() => expect(queue.find("OURS-2")).toBeDefined());
  flight.stop();
  const madeOf = ["OURS-1", "OURS-2"].map((one) => queue.find(one)?.basis?.length);
  await bytes.forget(queue.evict(["THEIRS", "OURS-1"], { landed: true }));
  return { madeOf, onceTheirsIsGone: await textOf(queue.find("OURS-2")!, bytes) };
};

/** Seventy writes, none of them answered: how many pieces each run of them is made of, and which don't read as they were written. */
export const chainOfMany = async () => {
  const bytes = inMemory();
  const rig = rigPump({ bytes, answer: () => new Promise(() => {}) });
  const texts = Array.from({ length: 70 }, (_, n) => FIRST + "print()\n".repeat(n));
  texts.forEach((text, n) => void write(rig, `TX-${n}`, text));
  await vi.waitFor(() => expect(rig.queue.size()).toBe(texts.length));
  rig.flight.stop();
  const pieces: number[] = [];
  for (const { basis = [] } of rig.queue.entries()) basis.length === 0 ? pieces.push(1) : (pieces[pieces.length - 1] = basis.length + 1);
  const read = await Promise.all(rig.queue.entries().map((item) => textOf(item, bytes)));
  return { pieces, unread: texts.filter((text, n) => read[n] !== text) };
};
