/**
 * What `writes.ts`'s tests call: a pump with the wire held open, so what it
 * chose to send can be inspected. Imported by `writes.ts` as a type only.
 */
import { inMemory, type Store } from "./bytes";
import { UNSOUND, type Id, type Response, type SubmittedRequest, type Write } from "./contract";
import { queue as makeQueue } from "./outbox";
import { pump, type Wiring } from "./writes";

const ENTRY = "ENTRY-1" as Id;

const writing = (transaction: string, content: string, seen = "SEEN-1"): Write =>
  ({
    op: "write",
    transaction,
    id: ENTRY,
    content_version: seen,
    content: { type: "text", content },
    draft: false,
  }) as never;

const settle = (ms = 40) => new Promise((wake) => setTimeout(wake, ms));

const APPLIED: Response = { rejected: false, draft: false };

const rigged = (more: Partial<Wiring> & { answer?: (request: SubmittedRequest) => Promise<Response> } = {}) => {
  const queue = makeQueue();
  const wire: SubmittedRequest[] = [];
  const counts = { announced: 0, unsound: 0 };
  const remembered: string[] = [];
  const lost: string[] = [];
  const flight = pump({
    queue,
    bytes: inMemory(),
    send: async (request) => {
      wire.push(request);
      return more.answer ? more.answer(request) : APPLIED;
    },
    announced: () => void (counts.announced += 1),
    remembered: (version) => void remembered.push(version),
    token: () => "V-1",
    unsound: () => void (counts.unsound += 1),
    lost: (entries) => void lost.push(...entries.map((one) => one.transaction)),
    ...more,
  });
  const queued = () => queue.entries().map((item) => item.request.transaction);
  return { queue, wire, flight, counts, remembered, lost, queued };
};

const write = (rig: ReturnType<typeof rigged>, transaction: string, content: string) =>
  rig.flight.write(ENTRY, writing(transaction, content), content, "text/plain");

export const waitsForCreate = async () => {
  let created: () => void = () => {};
  const creating = new Promise<void>((done) => (created = done));
  const rig = rigged({ landed: () => creating });
  void write(rig, "TX-1", "typed");
  await settle();
  const whileCreating = rig.wire.length;
  created();
  await settle();
  return { whileCreating, afterCreate: rig.wire.length, sent: rig.wire[0]?.transaction };
};

export const heldBackIsKept = async () => {
  const never = new Promise<void>(() => {}); // a create that never answers
  const rig = rigged({ landed: () => never });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sent: rig.wire.length, queued: rig.queued() };
};

export const refusedCreateStillDrains = async () => {
  const refusal = Promise.reject(new Error("create refused"));
  refusal.catch(() => undefined); // the barrier folds this away; keep node quiet
  const rig = rigged({ landed: () => refusal });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sent: rig.wire.length };
};

export const noBarrierNoDelay = async () => {
  const rig = rigged({ landed: () => undefined });
  void write(rig, "TX-1", "typed");
  await settle();
  return { sent: rig.wire.length };
};

/** Long enough that the edit script to the next is smaller than the next. */
const FIRST = "# long enough that a delta is the smaller\n";

export const chainOfTwo = async () => {
  let release: () => void = () => {};
  const first = new Promise<void>((go) => (release = go));
  const rig = rigged({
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
    remembered: rig.remembered,
  };
};

const ANSWERS: Record<string, Response> = {
  applied: APPLIED,
  draft: { rejected: false, draft: true },
  refused: { rejected: true, reason: "conflict" },
  unsound: { rejected: true, reason: UNSOUND },
};

export const answered = async (answer: keyof typeof ANSWERS) => {
  const rig = rigged({ answer: async () => ANSWERS[answer]! });
  const response = await write(rig, "TX-1", "typed");
  await settle();
  return {
    caller: response.rejected ? "refused" : response.draft ? "draft" : "applied",
    queued: rig.queued(),
    announced: rig.counts.announced,
    unsound: rig.counts.unsound,
  };
};

export const sendFails = async () => {
  const rig = rigged({
    answer: async () => {
      throw new Error("offline");
    },
  });
  const one = write(rig, "TX-1", "a").catch((reason: Error) => reason.message);
  void write(rig, "TX-2", "ab").catch(() => undefined);
  const caller = await one;
  await settle();
  return { caller, queued: rig.queued(), sent: rig.wire.map((one) => one.transaction) };
};

export const storeRefuses = async () => {
  const refusing: Store = {
    ...inMemory(),
    put: async () => {
      throw new Error("quota");
    },
  };
  const rig = rigged({ bytes: refusing });
  const caller = await write(rig, "TX-1", "typed").catch((reason: Error) => reason.message);
  await settle();
  return { caller, queued: rig.queued(), sent: rig.wire.length };
};

export const lostOnTheWayOut = async () => {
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
  const rig = rigged({ bytes: forgetful });
  const caller = await write(rig, "TX-1", "typed").catch((reason: Error) => reason.name);
  await settle();
  return { lost: rig.lost, caller, queued: rig.queued() };
};

/**
 * A send that fails twice and then lands, with nobody writing again: how
 * many times it went, what the caller heard, and whether it kept going
 * after it landed.
 */
export const retriedAlone = async () => {
  let failures = 2;
  const rig = rigged({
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
  return { caller, sent: sentByThen, afterItLanded: rig.wire.length - sentByThen, queued: rig.queued() };
};

/** Stopped while a retry is waiting: it never goes. */
export const stoppedWhileWaiting = async () => {
  const rig = rigged({
    retry: { minMs: 20, maxMs: 40 },
    answer: async () => {
      throw new Error("turned away");
    },
  });
  await write(rig, "TX-1", "typed").catch(() => undefined);
  rig.flight.stop();
  await settle(200);
  return { sent: rig.wire.length };
};

/** A refusal is an answer: nothing is retried. */
export const refusedIsNotRetried = async () => {
  const rig = rigged({
    retry: { minMs: 10, maxMs: 40 },
    answer: async () => ({ rejected: true, reason: "stale" }),
  });
  await write(rig, "TX-1", "typed");
  await settle(200);
  rig.flight.stop();
  return { sent: rig.wire.length };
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
  queue.capture(writing("THEIRS", FIRST), theirs);
  const flight = pump({
    queue,
    bytes,
    send: () => new Promise<Response>(() => {}), // the wire never answers: everything stays queued
    announced: () => {},
    remembered: () => {},
    token: () => "V-1",
    unsound: () => {},
    lost: () => {},
  });
  void flight.write(ENTRY, writing("OURS-1", `${FIRST}print(1)\n`), `${FIRST}print(1)\n`, "text/plain");
  void flight.write(ENTRY, writing("OURS-2", `${FIRST}print(1)\nprint(2)\n`), `${FIRST}print(1)\nprint(2)\n`, "text/plain");
  await settle();
  flight.stop();
  return {
    behindTheirs: queue.find("OURS-1")?.basis?.after ?? "whole",
    behindOurs: queue.find("OURS-2")?.basis?.after ?? "whole",
  };
};
