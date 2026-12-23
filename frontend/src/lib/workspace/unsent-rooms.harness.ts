/** Drives `handOverUnsent` for the examples in `unsent-rooms.ts`: a disk and a host in memory. */
import * as Y from "yjs";
import type { RestoredOutbox } from "../wsfs/kept";
import type { Persist } from "./room-types";
import { CONTENT } from "./room-text";
import type { Transaction } from "../wsfs/contract";
import { handOverUnsent, keptInHistoryOnly, withOldRoomsSaves } from "./unsent-rooms";

/**
 * A visit that finds saves of the files in `unsent`, one each time a file is
 * named, and `copies` of rooms by file. The host refuses a document that says
 * "refused", and never answers one that says "unanswered".
 */
export const comeBackTo = async ({
  unsent,
  answered = [],
  shared = true,
  copies,
}: {
  unsent: string[];
  answered?: string[];
  shared?: boolean;
  copies: Record<string, string>;
}) => {
  const outbox = {
    entries: unsent.map((id, at) => ({ request: { op: "write", id, shared, transaction: `${id}-${at}` } })),
    answeredTransactions: unsent.map((id, at) => `${id}-${at}`).filter((one) => answered.includes(one.split("-")[0])),
  } as unknown as RestoredOutbox;
  let stopped = 0;
  const persist: Persist = (entry, doc) => {
    if (copies[entry] !== undefined) doc.getText(CONTENT).insert(0, copies[entry]);
    return { whenLoaded: Promise.resolve(), stop: async () => void (stopped += 1) };
  };
  const given: Record<string, string> = {};
  const handOver = async (entry: string, update: Uint8Array) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    const text = doc.getText(CONTENT).toString();
    if (text === "refused") throw new Error("404");
    if (text === "unanswered") return new Promise<void>(() => {});
    given[entry] = text;
  };
  const withoutCopy = (await handOverUnsent(outbox, { persist, handOver, patienceMs: 50 })).map(({ transaction }) => transaction);
  return { given, stopped, withoutCopy };
};

/** Which saves of A and B still say that their room holds them, where A's were made in a room of an earlier generation. */
export const savesFromBeforeTheChange = async () => {
  const save = (id: string, n: number) => ({ request: { op: "write", id, shared: true, transaction: `${id}-${n}` } });
  const outbox = { entries: [save("A", 1), save("B", 1), save("A", 2)], answeredTransactions: [] } as unknown as RestoredOutbox;
  const restored = await withOldRoomsSaves(outbox, async (entry) => entry === "A");
  return restored.entries.map(({ request }) => `${request.transaction} ${(request as { shared?: boolean }).shared}`);
};

/** One save sent from an old room's queue: what the server made of it, and what the file says now. */
export const savesOfAnOldRoom = ({ standing, typed, now }: { standing: "refused" | "applied" | "unanswered"; typed: string; now: string }) => {
  const save = "T-1" as Transaction;
  const client = {
    at: async (_: string, version: string) => ({ kind: "text", text: version === save ? typed : now }),
    answered: async () => {
      if (standing === "unanswered") throw new Error("not answered");
    },
    history: async () => ({ versions: [{ transaction: save, standing }], more: false, hasServerAnswered: true }),
    entries: () => new Map([["A", { content_version: "V-9" }]]),
  } as unknown as Parameters<typeof keptInHistoryOnly>[1];
  return keptInHistoryOnly([{ entry: "A", transaction: save }], client);
};
