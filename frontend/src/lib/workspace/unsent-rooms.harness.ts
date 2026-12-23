/** Drives `handOverUnsent` for the examples in `unsent-rooms.ts`: a disk and a host in memory. */
import * as Y from "yjs";
import type { RestoredOutbox } from "../wsfs/kept";
import type { Persist } from "./room-types";
import { CONTENT } from "./room-text";
import { handOverUnsent } from "./unsent-rooms";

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
  await handOverUnsent(outbox, { persist, handOver, patienceMs: 50 });
  return { given, stopped };
};
