/**
 * The outbox, across page loads.
 *
 * WHY THIS IS NOT OPTIONAL. Everything else in this client exists so that work
 * reaches the server: the queue holds what has not been answered, chained
 * writes keep every snapshot rather than only the last, drafts keep text that
 * has reached nobody. All of it lived in one closure, and a reload emptied it.
 * A design whose whole claim is "a user never loses work" cannot keep the only
 * copy of that work in memory.
 *
 * BY WORKSPACE, and that is not tidiness. Queued work leaves the outbox when
 * the STREAM carries it, and a client only follows the stream of the workspace
 * it is looking at. Navigate to another one and the first one's queue has no
 * route to be drained -- so it must survive being unattended, and drain when
 * the user comes back. Every record here is scoped to a workspace for exactly
 * that reason.
 *
 * AND BY PERSON (`keepUnder`). A lab's computer is used by one student after
 * another. What one of them left waiting was sent by the next to open the
 * workspace, under the wrong name, or thrown away where that person may only
 * read. It waits for whoever made it.
 *
 * ROWS, NOT A DOCUMENT. Each queued item is its own record under its own
 * transaction. Two tabs on one workspace share this storage, and appending and
 * removing single rows is something they can both do without either of them
 * reading a whole outbox and writing back a version that forgot the other's
 * work.
 */
import type { Digest } from "./bytes";
import type { Id, Transaction } from "./contract";
import type { Entry } from "./outbox";

/**
 * What a person's unsent work in a workspace is kept under in this browser:
 * the `keptUnder` of `connect`, and what `startPersistence` is given.
 */
export const keepUnder = (workspace: Id, person: string | undefined): Id =>
  person === undefined ? workspace : `${workspace}:${person}`;

/**
 * The queue is not being written down.
 *
 * The one failure that must never be quiet. Everything else here degrades
 * into "sent later"; under this, what has not been sent is in the page alone,
 * and a client that swallowed it would go on looking exactly like one that
 * was safe. Quota is
 * called out by name because it is both the likeliest cause and the only one
 * a person can do something about.
 */
export type StorageTrouble = {
  /** Said to the person whose work it is, as a sentence without its full stop. */
  message: string;
  /** What the browser said, for whoever looks into it. */
  reason: string;
  /** Whether the store is simply full, which a person can act on. */
  full: boolean;
};

/** What a client starts with, having been here before. */
export type RestoredOutbox = {
  /** The queue as it was written down, oldest first. */
  entries: Entry[];
  /**
   * Answers the confirmed map cannot speak to: drafts, refusals, and writes a
   * later write has moved past -- and every answer besides, because which of
   * those a transaction IS changes as the workspace moves on. Kept whole for
   * that reason: see `Answers.answeredTransactions` in `waiting.ts`.
   */
  answeredTransactions: Transaction[];
};

/** A first visit: nothing queued, nothing answered. */
export const nothing: RestoredOutbox = { entries: [], answeredTransactions: [] };

/**
 * One change to the queue, whole.
 *
 * `entries` and `removals` travel TOGETHER, and that is the entire reason this is
 * a record rather than two methods. Taking out a write changes what the one made
 * after it says it was made from, so an eviction is a removal and an amendment at
 * once, and a store killed between the two would keep one that was made after
 * nothing it knows.
 *
 * `landed`, as `Queue.evict` was told: a store that other tabs write to amends the
 * rows that are there, some of which this tab has never seen.
 */
export type Change = { entries?: Entry[]; removals?: Transaction[]; landed?: boolean };

/**
 * Where the queue is written down.
 *
 * Every method is fire-and-forget. A caller that awaited each one would make
 * the outbox's own bookkeeping wait on a disk, and the queue in memory is
 * already correct -- what this buys is the NEXT page load, not this one.
 */
export type OutboxStore = {
  /** The queue moved. Applied as one indivisible change. */
  recordChange: (change: Change) => void;
  /** The server answered these, and no stream event may ever mention them. */
  recordAnswers: (transactions: Transaction[]) => void;
};

/** Kept nowhere. What a consumer gets by saying nothing, and what tests use. */
export const nowhere: OutboxStore = {
  recordChange: () => {},
  recordAnswers: () => {},
};

/**
 * A `OutboxStore` and a `RestoredOutbox` over ordinary maps.
 *
 * For tests, with one client at a time: what two tabs do to one store is
 * `indexed.ts`'s business, which can be run over a stand-in for IndexedDB. Like a
 * disk, it keeps what a row said when it was told, and gives nobody the very object
 * that somebody else has.
 */
export const createInMemoryStorage = (snapshot: RestoredOutbox = nothing) => {
  const entries = new Map<Transaction, Entry>(
    snapshot.entries.map((entry) => [entry.request.transaction, structuredClone(entry)]),
  );
  const recordedTransactions = new Set<Transaction>(snapshot.answeredTransactions);

  const store: OutboxStore = {
    recordChange: ({ entries: rows = [], removals = [] }) => {
      for (const entry of rows) entries.set(entry.request.transaction, structuredClone(entry));
      for (const transaction of removals) entries.delete(transaction);
    },
    recordAnswers: (transactions) => {
      for (const transaction of transactions) recordedTransactions.add(transaction);
    },
  };

  return {
    outboxStore: store,
    /** What a fresh client would be handed, were it to start now. */
    restoreOutbox: (): RestoredOutbox => ({
      entries: structuredClone([...entries.values()]),
      answeredTransactions: [...recordedTransactions],
    }),
  };
};

/**
 * The digests a set of queued items still needs.
 *
 * Of a row, that is all that its text is made of. Read off what is WRITTEN DOWN
 * where bytes are let go of there, since another tab's rows are among those.
 */
export const collectDigests = (entries: Iterable<Entry>): Set<Digest> => {
  const digests = new Set<Digest>();
  for (const entry of entries) {
    if (entry.content !== undefined) digests.add(entry.content);
    for (const digest of entry.basis ?? []) digests.add(digest);
  }
  return digests;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { keepAcrossALoad, collectFromRows } from "./kept.harness";
import type { takeTurns } from "./shared-computer.harness";

declare namespace keepUnder {
  /** What Ada left in a browser waits there through Ben's visit, and is saved as Ada's. */
  export type SharedComputer = Table<
    typeof takeTurns,
    [
      [args: ["a save waiting"], expected: { inBetween: "start\n"; file: "start\nAda's\n"; savedBy: "ada" }],
      [args: ["typing as the page went"], expected: { inBetween: "start\n"; file: "start\nAda's\n"; savedBy: "ada" }],
    ]
  >;
}

declare namespace createInMemoryStorage {
  /**
   * What a fresh client would be handed: every row written and not since
   * gone, and every answer recorded. A change is applied WHOLE -- the amended
   * row and the removed one land together.
   */
  export type AcrossALoad = Expect<
    Invoke<typeof keepAcrossALoad, []>,
    "=",
    { entries: ["TX-2", "TX-3"]; after: undefined; answeredTransactions: ["TX-0", "TX-1"] }
  >;
}

declare namespace collectDigests {
  /** a row's own payload and all that its delta is made from, across rows, once each */
  export type Digests = Expect<
    Invoke<typeof collectFromRows, []>,
    "=",
    ["D-1", "D-2", "D-0"]
  >;
}

declare namespace nowhere {
  /** kept nowhere, and quietly: what a consumer gets by saying nothing */
  export type Inert = Expect<
    Invoke<typeof nowhere.recordChange, [change: { removals: ["TX-1"] }]>,
    "=",
    undefined
  >;
}
