/**
 * What `outbox.ts`'s tests call: queues over an in-memory byte store, and
 * what they did, as plain values. Imported by `outbox.ts` as a type only.
 */
import { inMemory } from "./bytes";
import { create, enqueue, rename, write } from "./fixtures.harness";
import type { Change, OutboxStore } from "./kept";
import { encodeDelta, presentQueue, queue, textOf, type ElidedWrite, type Entry } from "./outbox";
import type { Body, SubmittedRequest } from "./contract";

const request = (item: Entry) => item.request as SubmittedRequest;

const recordChanges = () => {
  const changes: Change[] = [];
  const store: OutboxStore = { recordChange: (change) => void changes.push(change), recordAnswers: () => {} };
  return { changes, store };
};

export const captureWrites = () => {
  const { changes, store } = recordChanges();
  const outbox = queue([], store);
  const text = outbox.capture(request(write("E-1", "01a01976-a100-7000-8000-000000000001")), "D-1");
  const binary = outbox.capture(
    {
      ...request(write("E-2", "TX-B")),
      content: { type: "binary", digest: "D-2", size: 3, mime: "image/png" },
    } as never,
    "D-2",
  );
  const behind = outbox.capture(request(write("E-1", "TX-C")), "D-3", ["D-A"]);
  return {
    text: {
      content: (text.request as { content: unknown }).content,
      digest: text.content,
      at: text.at,
    },
    binary: {
      content: ((binary.request as { content: { mime: string } }).content).mime,
    },
    basis: behind.basis,
    recordedTransactions: changes.flatMap((change) =>
      (change.entries ?? []).map((one) => one.request.transaction),
    ),
  };
};

export const chainOf = () =>
  queue([
    write("E-1", "W-1"),
    rename("E-1", "x.py", "R-1"),
    write("E-2", "W-2"),
    write("E-1", "W-3"),
  ])
    .chain("E-1")
    .map((one) => one.request.transaction);

export const evictFromChains = () => {
  const { changes, store } = recordChanges();
  const outbox = queue(
    [
      { ...write("E-1", "TX-SOLO"), content: "D-SOLO" },
      { ...write("E-2", "TX-HEAD"), content: "D-HEAD" },
      { ...write("E-2", "TX-TAIL"), content: "D-TAIL", basis: ["D-HEAD"], after: "TX-HEAD" },
      // another entry whose text happens to hash the same as the head's
      { ...write("E-3", "TX-SHARES"), content: "D-HEAD" },
    ],
    store,
  );
  const releasedDigests = outbox.evict(["TX-SOLO", "TX-HEAD"]);
  const change = changes.at(-1)!;
  return {
    releasedDigests,
    tail: { basis: outbox.find("TX-TAIL")?.basis, after: outbox.find("TX-TAIL")?.after },
    change: {
      entries: (change.entries ?? []).map((one) => one.request.transaction),
      removals: change.removals,
    },
    remaining: outbox.entries().map((one) => one.request.transaction),
  };
};

export const textOfChain = async () => {
  const bytes = inMemory();
  const put = (text: string) => bytes.put(text);
  const one = await put("one\n");
  const two = await put(encodeDelta("one\n", "one\ntwo\n"));
  const three = await put(encodeDelta("one\ntwo\n", "one\ntwo\nthree\n"));
  const outbox = queue([
    { ...write("E-1", "T-1"), content: one },
    { ...write("E-1", "T-2"), content: two, basis: [one] },
    { ...write("E-1", "T-3"), content: three, basis: [one, two] },
  ]);
  const read = (transaction: string) => textOf(outbox.find(transaction)!, bytes);
  const result = { head: await read("T-1"), second: await read("T-2"), third: await read("T-3") };
  // the head is answered, and T-2 reads without it
  outbox.evict(["T-1"]);
  return { ...result, afterHeadLeft: await read("T-2") };
};

export const loseBytes = async (which: "own" | "basis") => {
  const bytes = inMemory();
  const delta = await bytes.put(encodeDelta("a", "ab"));
  const outbox = queue(
    which === "own"
      ? [{ ...write("E-1", "TX-1"), content: "NEVER-STORED" }]
      : [{ ...write("E-1", "TX-1"), content: delta, basis: ["NEVER-STORED"] }],
  );
  try {
    await textOf(outbox.find("TX-1")!, bytes);
    return "read";
  } catch (reason) {
    const failure = reason as Error & { transaction?: string };
    return { name: failure.name, transaction: failure.transaction, message: failure.message };
  }
};

export const replayQueue = async () => {
  const bytes = inMemory();
  const whole = await bytes.put("whole text");
  const items: Entry[] = [
    create("E-0", "new.py", "C-1", null),
    { ...write("E-1", "W-1"), content: whole },
    { ...write("E-1", "W-2"), content: whole },
    { ...write("E-2", "LOST"), content: "NOT-THERE" },
    enqueue({
      op: "write",
      id: "E-3",
      transaction: "B-1",
      content: { type: "binary", digest: "D", size: 1, mime: "x/y" },
    } as never),
  ];
  const outbox = queue(items);
  // the text writes, as the queue holds them: elided
  for (const item of outbox.entries())
    if ((item.request as { op: string }).op === "write" && (item.request as { content: { type: string } }).content.type === "text")
      (item.request as { content: unknown }).content = null;
  const { requests, unreadable } = await presentQueue(outbox.entries(), bytes);
  return {
    requests: requests.map((one) => ({
      op: one.op,
      transaction: one.transaction,
      content:
        "content" in one && one.content
          ? (one.content as Body).type === "text"
            ? (one.content as { content: string }).content
            : "binary"
          : undefined,
    })),
    unreadable,
  };
};

/**
 * A chain whose head has left, so the next write -- a delta -- is now at the
 * front: a reconnect presents it (whole, as the server needs it) and it is
 * answered. The write behind it must still read as its own text.
 */
export const presentDeltaHead = async () => {
  const bytes = inMemory();
  const put = (text: string) => bytes.put(text);
  const one = await put("one\n");
  const two = await put(encodeDelta("one\n", "one\ntwo\n"));
  const three = await put(encodeDelta("one\ntwo\n", "one\ntwo\nthree\n"));
  const outbox = queue([
    { ...write("E-1", "T-1"), content: one },
    { ...write("E-1", "T-2"), content: two, basis: [one] },
    { ...write("E-1", "T-3"), content: three, basis: [one, two] },
  ]);
  for (const item of outbox.entries()) (item.request as { content: unknown }).content = null;
  outbox.evict(["T-1"]);
  // A reconnect: Initialize presents the head of each chain, and it is answered.
  const { requests } = await presentQueue(outbox.entries(), bytes);
  bytes.forget(outbox.evict(requests.map((one) => one.transaction)));
  try {
    return { requests: requests.map((one) => one.transaction), third: await textOf(outbox.find("T-3")!, bytes) };
  } catch (reason) {
    return { requests: requests.map((one) => one.transaction), third: `threw: ${(reason as Error).message}` };
  }
};

/**
 * A chain of four, and another tab sent some of it, so those go from here while they
 * are deltas still. `gone`: which go, a list at a time. What is left reads, once the
 * store has let go of what nothing names, and what the last was made from.
 */
export const leaveAsDeltas = async (...gone: string[][]) => {
  const bytes = inMemory();
  const texts = ["one\n", "one\ntwo\n", "one\ntwo\nthree\n", "two\nthree\nfour\n"];
  const items: Entry[] = [];
  const pieces: string[] = [];
  for (const [n, text] of texts.entries()) {
    const content = await bytes.put(n === 0 ? text : encodeDelta(texts[n - 1]!, text));
    items.push({ ...write("E-1", `T-${n + 1}`), content, ...(n === 0 ? {} : { basis: [...pieces], after: `T-${n}` }) });
    pieces.push(content);
  }
  const outbox = queue(items);
  for (const some of gone) await bytes.forget(outbox.evict(some, { landed: true }));
  const read = [];
  for (const item of outbox.entries()) read.push(await textOf(item, bytes).catch((reason: Error) => reason.name));
  const last = outbox.find("T-4")!;
  return { read, follows: (last.request as ElidedWrite).content_version, after: last.after };
};

/**
 * Those in front leave while the last of three is being read, at every moment there is:
 * before its first question to the store, its second, and so on. What it reads as, each once.
 */
export const leaveWhileRead = async () => {
  const seen = new Set<string>();
  for (let moment = 1; moment <= 6; moment += 1) {
    const kept = inMemory();
    let asked = 0;
    let leave = () => {};
    const bytes = { ...kept, text: async (digest: string) => ((asked += 1) === moment && leave(), kept.text(digest)) };
    const one = await kept.put("one\n");
    const two = await kept.put(encodeDelta("one\n", "one\ntwo\n"));
    const outbox = queue([
      { ...write("E-1", "T-1"), content: one },
      { ...write("E-1", "T-2"), content: two, basis: [one] },
      { ...write("E-1", "T-3"), content: await kept.put(encodeDelta("one\ntwo\n", "one\ntwo\nthree\n")), basis: [one, two] },
    ]);
    leave = () => void kept.forget(outbox.evict(["T-1", "T-2"], { landed: true }));
    seen.add(await textOf(outbox.find("T-3")!, bytes).catch((reason: Error) => reason.name));
  }
  return [...seen];
};

/**
 * A chain whose first bytes are lost, and one stored whole behind it: what each reads as.
 * And a delta of which every piece reads, but not as what it was made against.
 */
export const loseAPiece = async () => {
  const bytes = inMemory();
  const two = await bytes.put(encodeDelta("one\n", "one\ntwo\n"));
  const three = await bytes.put(encodeDelta("one\ntwo\n", "one\ntwo\nthree\n"));
  const wrong = await bytes.put("something else entirely");
  const items: Entry[] = [
    { ...write("E-1", "T-1"), content: "NEVER-STORED" },
    { ...write("E-1", "T-2"), content: two, basis: ["NEVER-STORED"] },
    { ...write("E-1", "T-3"), content: three, basis: ["NEVER-STORED", two] },
    { ...write("E-1", "T-4"), content: await bytes.put("whole") },
    { ...write("E-1", "T-5"), content: await bytes.put(encodeDelta("abcdef", "abc")), basis: [wrong] },
  ];
  return Promise.all(items.map((item) => textOf(item, bytes).catch((reason: Error) => reason.name)));
};
