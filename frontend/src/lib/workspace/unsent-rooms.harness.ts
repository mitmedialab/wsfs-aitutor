/** Drives `handOverUnsent` for the examples in `unsent-rooms.ts`: a disk and a host in memory. */
import * as Y from "yjs";
import type { RestoredOutbox } from "../wsfs/kept";
import { onTestFinished, vi } from "vitest";
import type { Workspace } from "../wsfs/types";
import type { Enter, Host, Persist } from "./room-types";
import { CONTENT } from "./room-text";
import { provider } from "./room.harness";
import { Rooms } from "./rooms";
import type { Transaction } from "../wsfs/contract";
import { handOverUnsent, keptInHistoryOnly, lastUnsentTyping, storeWhatRoomsHold, withOldRoomsSaves } from "./unsent-rooms";

/**
 * A visit that finds saves of the files in `unsent`, one each time a file is
 * named, and `copies` of rooms by file. The host refuses a document that says
 * "refused", and never answers one that says "unanswered". `draft`: they were
 * kept as drafts, their room having been out of touch.
 */
export const comeBackTo = async ({
  unsent,
  answered = [],
  shared = true,
  draft = false,
  copies,
}: {
  unsent: string[];
  answered?: string[];
  shared?: boolean;
  draft?: boolean;
  copies: Record<string, string>;
}) => {
  const outbox = {
    entries: unsent.map((id, at) => ({ request: { op: "write", id, shared, draft, transaction: `${id}-${at}` } })),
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
  return { given, stopped, withoutCopy, seenTo: lastUnsentTyping(outbox).map(({ transaction }) => transaction) };
};

/**
 * A visit that has sent its saves of `files` again: what each file says since,
 * and its room, null for one that cannot be opened. What the files say once
 * the page has seen to them, how often it stored, and the rooms it is still in.
 */
export const comeBackToOthersWork = async (files: Record<string, { file: string; room: string | null }>) => {
  vi.useFakeTimers();
  onTestFinished(() => void vi.useRealTimers());
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  onTestFinished(() => void vi.restoreAllMocks());
  const said = Object.fromEntries(Object.entries(files).map(([entry, { file }]) => [entry, file]));
  let [stores, joined] = [0, 0];
  const workspace = {
    watch: () => () => {},
    entries: () => new Map(Object.keys(files).map((entry) => [entry, { content_version: "V-1" }])),
    index: () => ({ paths: () => Object.keys(files), at: (path: string) => ({ id: path }) }),
    read: async (path: string) => ({ kind: "text", text: said[path] }),
    readCached: (path: string) => ({ kind: "text", text: said[path] }),
    readConfirmed: (path: string) => ({ kind: "text", text: said[path] }),
    answered: async () => {},
    unansweredSince: () => undefined,
    writeShared: (entry: string, text: string) => {
      stores += 1;
      said[entry] = text;
      return { transaction: "V-2", settled: Promise.resolve({ rejected: false }) };
    },
  } as unknown as Workspace;
  const enter: Enter = (entry, doc) => {
    joined += 1;
    doc.getText(CONTENT).insert(0, files[entry].room ?? "");
    return { provider: provider(true), leave: () => void (joined -= 1) };
  };
  const answer = async (entry: string) => {
    if (files[entry].room === null) throw new Error("502");
    return "V-1";
  };
  const host: Host = { settle: answer, open: answer, isWhole: async () => true, markStored: async () => {}, handOver: async () => {} };
  const persist: Persist = () => ({ whenLoaded: Promise.resolve(), stop: async () => {} });
  const seen = storeWhatRoomsHold(
    Object.keys(files).map((entry) => ({ entry, transaction: "V-1" as Transaction })),
    new Rooms(workspace, enter, host, persist),
    { staysMs: 5_000 },
  );
  await vi.advanceTimersByTimeAsync(60_000);
  await seen;
  return { files: said, stores, stillJoined: joined };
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
