/**
 * What `outbox.ts`'s tests call: queues over an in-memory byte store, and
 * what they did, as plain values. Imported by `outbox.ts` as a type only.
 */
import { inMemory } from "./bytes";
import { create, queued, rename, write } from "./fixtures.harness";
import type { Change, Kept } from "./kept";
import { chained, presenting, queue, textOf, type Entry } from "./outbox";
import type { SubmittedRequest } from "./contract";

const request = (item: Entry) => item.request as SubmittedRequest;

const recording = () => {
  const changes: Change[] = [];
  const store: Kept = { moved: (change) => void changes.push(change), answered: () => {} };
  return { changes, store };
};

export const captured = () => {
  const { changes, store } = recording();
  const outbox = queue([], store);
  const text = outbox.capture(request(write("E-1", "01a01976-a100-7000-8000-000000000001")), "D-1");
  const binary = outbox.capture(
    {
      ...request(write("E-2", "TX-B")),
      content: { type: "binary", digest: "D-2", size: 3, mime: "image/png" },
    } as never,
    "D-2",
  );
  const behind = outbox.capture(request(write("E-1", "TX-C")), "D-3", "TX-A");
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
    told: changes.flatMap((change) =>
      (change.written ?? []).map((one) => one.request.transaction),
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

export const evicting = () => {
  const { changes, store } = recording();
  const outbox = queue(
    [
      { ...write("E-1", "TX-SOLO"), content: "D-SOLO" },
      { ...write("E-2", "TX-HEAD"), content: "D-HEAD" },
      { ...write("E-2", "TX-TAIL"), content: "D-TAIL", basis: { after: "TX-HEAD" } },
      // another entry whose text happens to hash the same as the head's
      { ...write("E-3", "TX-SHARES"), content: "D-HEAD" },
    ],
    store,
  );
  const released = outbox.evict(["TX-SOLO", "TX-HEAD"]);
  const change = changes.at(-1)!;
  return {
    released,
    handedOver: outbox.find("TX-TAIL")?.basis?.content,
    told: {
      written: (change.written ?? []).map((one) => one.request.transaction),
      gone: change.gone,
    },
    left: outbox.entries().map((one) => one.request.transaction),
  };
};

export const promoting = () => {
  const outbox = queue([
    { ...write("E-1", "TX-HEAD"), content: "D-HEAD" },
    { ...write("E-1", "TX-TAIL"), content: "D-DELTA", basis: { after: "TX-HEAD" } },
  ]);
  const released = outbox.promote("TX-TAIL", "D-WHOLE");
  const item = outbox.find("TX-TAIL")!;
  return { released, content: item.content, basis: item.basis };
};

export const textOfChain = async () => {
  const bytes = inMemory();
  const put = (text: string) => bytes.put(text);
  const one = await put("one\n");
  const two = await put(chained("one\n", "one\ntwo\n"));
  const three = await put(chained("one\ntwo\n", "one\ntwo\nthree\n"));
  const outbox = queue([
    { ...write("E-1", "T-1"), content: one },
    { ...write("E-1", "T-2"), content: two, basis: { after: "T-1" } },
    { ...write("E-1", "T-3"), content: three, basis: { after: "T-2" } },
  ]);
  const read = (transaction: string) => textOf(outbox.find(transaction)!, outbox, bytes);
  const result = { head: await read("T-1"), second: await read("T-2"), third: await read("T-3") };
  // the head is answered: T-2 is handed its digest, and still reads
  outbox.evict(["T-1"]);
  return { ...result, afterHeadLeft: await read("T-2") };
};

export const lostBytes = async (which: "own" | "basis") => {
  const bytes = inMemory();
  const delta = await bytes.put(chained("a", "ab"));
  const outbox = queue(
    which === "own"
      ? [{ ...write("E-1", "TX-1"), content: "NEVER-STORED" }]
      : [{ ...write("E-1", "TX-1"), content: delta, basis: { after: "TX-0" } }],
  );
  try {
    await textOf(outbox.find("TX-1")!, outbox, bytes);
    return "read";
  } catch (reason) {
    const lost = reason as Error & { transaction?: string };
    return { name: lost.name, transaction: lost.transaction, message: lost.message };
  }
};

export const presented = async () => {
  const bytes = inMemory();
  const whole = await bytes.put("whole text");
  const items: Entry[] = [
    create("E-0", "new.py", "C-1", null),
    { ...write("E-1", "W-1"), content: whole },
    { ...write("E-1", "W-2"), content: whole },
    { ...write("E-2", "LOST"), content: "NOT-THERE" },
    queued({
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
  const { presented, unreadable } = await presenting(outbox.entries(), outbox, bytes);
  return {
    presented: presented.map((one) => ({
      op: one.op,
      transaction: one.transaction,
      content:
        "content" in one && one.content
          ? one.content.type === "text"
            ? one.content.content
            : "binary"
          : undefined,
    })),
    unreadable,
  };
};

/**
 * A chain whose head has left, so the next write -- a delta -- is now at the
 * front: a reconnect presents it (whole, as the server needs it) and it is
 * answered. The write behind it is handed its basis on the way past, and must
 * still read as its own text.
 */
export const presentedDeltaHead = async () => {
  const bytes = inMemory();
  const put = (text: string) => bytes.put(text);
  const one = await put("one\n");
  const two = await put(chained("one\n", "one\ntwo\n"));
  const three = await put(chained("one\ntwo\n", "one\ntwo\nthree\n"));
  const outbox = queue([
    { ...write("E-1", "T-1"), content: one },
    { ...write("E-1", "T-2"), content: two, basis: { after: "T-1" } },
    { ...write("E-1", "T-3"), content: three, basis: { after: "T-2" } },
  ]);
  for (const item of outbox.entries()) (item.request as { content: unknown }).content = null;
  outbox.evict(["T-1"]);
  // A reconnect: Initialize presents the head of each chain, and it is answered.
  const { presented } = await presenting(outbox.entries(), outbox, bytes);
  bytes.forget(outbox.evict(presented.map((one) => one.transaction)));
  try {
    return { presented: presented.map((one) => one.transaction), third: await textOf(outbox.find("T-3")!, outbox, bytes) };
  } catch (reason) {
    return { presented: presented.map((one) => one.transaction), third: `threw: ${(reason as Error).message}` };
  }
};

/**
 * A chain of three, the head's bytes lost: T-2 is unreadable, and dropped.
 * What T-3 is handed on the way past must not be T-2's delta -- an edit
 * script read as text gives "delete mismatch", or garbage -- so T-3 says it is
 * lost too, as lost bytes, rather than throwing anything else.
 */
export const deltaLeavingUnpromoted = async () => {
  const bytes = inMemory();
  const two = await bytes.put(chained("one\n", "one\ntwo\n"));
  const three = await bytes.put(chained("one\ntwo\n", "one\ntwo\nthree\n"));
  const outbox = queue([
    { ...write("E-1", "T-1"), content: "NEVER-STORED" },
    { ...write("E-1", "T-2"), content: two, basis: { after: "T-1" } },
    { ...write("E-1", "T-3"), content: three, basis: { after: "T-2" } },
  ]);
  outbox.evict(["T-1"]);
  outbox.evict(["T-2"]);
  const handed = outbox.find("T-3")?.basis?.content;
  // and a delta whose basis reads, but not as what it was made against
  const wrong = await bytes.put("something else entirely");
  const mismatched = queue([
    { ...write("E-1", "M-1"), content: wrong },
    { ...write("E-1", "M-2"), content: await bytes.put(chained("abcdef", "abc")), basis: { after: "M-1" } },
  ]);
  const name = async (reading: Promise<string>) => reading.then(() => "read", (reason: Error) => reason.name);
  return {
    handed,
    third: await name(textOf(outbox.find("T-3")!, outbox, bytes)),
    mismatched: await name(textOf(mismatched.find("M-2")!, mismatched, bytes)),
  };
};
