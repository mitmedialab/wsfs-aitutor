/**
 * What the workspace looked like, and what running it produced: a snapshot
 * (`Workspace.snapshot`), a run recorded against one (`Workspace.recordExecution`),
 * when the server has what is on screen (`Workspace.whenAnswered`), and which
 * transactions a snapshot names that only this client holds (`Workspace.unsettled`).
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring` and hands
 * them out on the `Workspace` it returns.
 */
import type { ConfirmedView } from "./confirmed";
import { changesNothing, type Id, type Metadata, type Response, type SubmittedRequest, type Transaction } from "./contract";
import type * as effective from "./effective";
import { mint } from "./identity";
import { offset } from "./minted";
import type * as outbox from "./outbox";
import type { Workspace } from "./types";
import type { Answers } from "./waiting";

/**
 * What a kernel produced, reduced to what can actually be stored.
 *
 * A queued transaction is WRITTEN DOWN, and IndexedDB stores it by structured
 * clone -- which refuses a class instance, a proxy, a function. Kernel output
 * is full of those, and the failure is not local: the clone throws, the whole
 * durable write fails, and the client reports that the outbox has stopped
 * reaching disk. One unstorable output turns into "your work is not being
 * saved".
 *
 * JSON is the right filter rather than a lucky one: the server stores these
 * as JSONB, so anything that does not survive the round trip was never going
 * to be kept anyway. Doing it HERE means the queue only ever holds what the
 * wire and the disk can both take.
 */
const makeStorable = (outputs: unknown[]): unknown[] => {
  try {
    return JSON.parse(JSON.stringify(outputs)) as unknown[];
  } catch {
    /** Circular, or holding a BigInt. Better to keep the run than the shape. */
    return outputs.map((one) => ({
      unstorable: Object.prototype.toString.call(one),
    }));
  }
};

/** What snapshots read and send through, lent by `connect`. */
export type Wiring = {
  /** What the server has confirmed, as it stands at the moment of asking. */
  confirmedView: () => ConfirmedView;
  /** What this client shows at the moment of asking: confirmed, with queued work laid over. */
  view: () => effective.View;
  queue: outbox.Queue;
  /** See `Workspace.shown`. */
  shown: Workspace["shown"];
  /** See `Answers.answeredTransactions`. */
  recordedTransactions: Answers["answeredTransactions"];
  /** See `Answers.awaitAnswer`. */
  waitUntilHeard: Answers["awaitAnswer"];
  /** Queue a transaction and send it: `submit` in `mutations.ts`. */
  submit: (request: SubmittedRequest) => Promise<Response>;
  /** One request that may outlive the page, and is not queued. */
  submitLeaving: (request: SubmittedRequest) => Promise<Response>;
};

/**
 * A snapshot or a run that the server refuses is dropped: said again, it would say
 * something else than what was on screen. It is in the console, and nowhere else.
 */
export const sayIfDropped = (request: Pick<SubmittedRequest, "op"> | undefined, reason: string): void => {
  if (request !== undefined && changesNothing(request))
    console.warn(`The server refused a ${request.op === "snapshot" ? "snapshot" : "run"}, which is dropped: ${reason}`);
};

/** Snapshots, runs and what is unsettled, over what `connect` lends. */
export const createRecorder = (
  wiring: Wiring,
): Pick<Workspace, "snapshot" | "recordExecution" | "whenAnswered" | "unsettled"> => {
  const { confirmedView, view, queue, shown, recordedTransactions, waitUntilHeard, submit, submitLeaving } =
    wiring;

  return {
    snapshot: (entries, { storedTransactions = new Map() } = {}) => {
      const transaction = mint();
      const seenVersions = entries
        .map((id) => confirmedView().get(id) ?? view().get(id))
        .filter((metadata): metadata is Metadata => metadata !== undefined)
        .map((metadata) => ({
          id: metadata.id,
          name_version: metadata.name_version,
          parent_version: metadata.parent_version,
          deleted_version: metadata.deleted_version,
          content_version: storedTransactions.get(metadata.id) ?? shown(metadata.id)?.version ?? null,
        }));
      const settled = submit({
        op: "snapshot",
        transaction,
        // It is about no one entry: what becomes of one is not to become of the snapshot.
        id: transaction,
        entries: seenVersions,
      } as SubmittedRequest);
      return { transaction, settled };
    },

    recordExecution: (entry, snapshot, outputs, ok, { transaction = mint(), leaving = false } = {}) => {
      const request = {
        op: "execute",
        transaction,
        id: entry,
        snapshot,
        outputs: makeStorable(outputs),
        ok,
      } as SubmittedRequest;
      return { transaction, settled: leaving ? submitLeaving({ ...request, offset: offset() }) : submit(request) };
    },

    /** The last of each: writes to one file are answered in the order they were made. */
    whenAnswered: async (entries) => {
      const last = entries.flatMap((id) => queue.newest(id) ?? []);
      await Promise.all(last.map((transaction) => waitUntilHeard(transaction)));
    },

    /**
     * Read off the CONFIRMED map rather than off the outbox, and the
     * difference matters. A transaction the outbox has never heard of is not
     * settled -- it is one this client has not got round to queueing, or one
     * whose bytes died with a tab, and answering "portable" for either would
     * be answering for something that does not exist anywhere.
     *
     * Every transaction a snapshot names is a property token of something it
     * was showing, so a token standing in the confirmed map is exactly the
     * question "has the server told me about this", asked completely.
     *
     * Plus everything the server has answered for, which the confirmed map
     * cannot speak to: drafts, refusals, and writes a later write has moved
     * past.
     */
    unsettled: (transactions) => {
      const settledTransactions = currentVersions();
      for (const transaction of recordedTransactions) settledTransactions.add(transaction);
      return [...transactions].filter(
        (transaction) => !settledTransactions.has(transaction),
      );
    },
  };

  function currentVersions(): Set<Transaction> {
    const confirmedTransactions = new Set<Transaction>();
    for (const entry of confirmedView().values()) {
      confirmedTransactions.add(entry.name_version);
      confirmedTransactions.add(entry.parent_version);
      confirmedTransactions.add(entry.deleted_version);
      if (entry.content_version != null) confirmedTransactions.add(entry.content_version);
    }
    return confirmedTransactions;
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { dropWhatIsRefused, snapshotOfANewFile, snapshotOfWhatIsShown, snapshotWithNoConnection } from "./own-saves.harness";
import type {
  runBehindAFailedSnapshot,
  snapshotBehindAWrite,
  snapshotOfStored,
  snapshotOfWhatIsUnanswered,
  snapshotWithNothingToWaitFor,
  waitForAnswers,
} from "./workspace.harness";

/**
 * What a snapshot names: the version whose text is on screen (`Workspace.shown`).
 * That is this client's own save while it is on its way, and not the version the
 * server has confirmed: a run would be linked to, and the tutor shown, the code
 * before the student's last few saves.
 */
declare namespace connect.snapshot {
  /**
   * A write in flight is named, and the snapshot does not wait for its answer:
   * the server keeps the name of a write it has not had yet. Refused, it is named
   * all the same: the server keeps a refused write and rebuilds it like any other.
   */
  export type BehindAWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["accepted"]>,
    "=",
    { beforeTheAnswer: ["write", "snapshot"]; after: ["write", "snapshot"]; namedVersion: "the write"; rejected: false }
  >;
  export type BehindARefusedWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["refused"]>,
    "=",
    { beforeTheAnswer: ["write", "snapshot"]; after: ["write", "snapshot"]; namedVersion: "the write"; rejected: false }
  >;

  /** Never what nobody is shown, though it is this client's own and newer. */
  export type NothingHidden = Table<
    typeof snapshotOfWhatIsShown,
    [
      [args: ["a write that came too late"], expected: { shown: "start\ntheirs\n"; named: "start\ntheirs\n" }],
      [args: ["a draft"], expected: { shown: "start\n"; named: "start\n" }],
    ]
  >;

  /** What the caller just sent -- here a draft -- is named, though it isn't in the outbox yet and goes later. */
  export type StoredDraft = Expect<
    Invoke<typeof snapshotOfStored, []>,
    "=",
    { beforeTheAnswer: ["snapshot", "write"]; namedVersion: "the draft" }
  >;

  /** Nothing of this client's own unanswered: the version the server has confirmed. */
  export type NothingToWaitFor = Expect<
    Invoke<typeof snapshotWithNothingToWaitFor, []>,
    "=",
    { op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;

  /**
   * It goes after the create of every file it names: the server would leave out one
   * that it has never heard of. It is in the outbox meanwhile, whole.
   */
  export type WaitsForANewFile = Expect<
    Invoke<typeof snapshotOfWhatIsUnanswered, []>,
    "=",
    { sent: false; queued: { content: "the write"; entries: ["MAIN", "the new file"] } }
  >;

  /** A new file is in it however late the server hears of that, and also if it was made before the page was loaded. */
  export type OfANewFile = Table<
    typeof snapshotOfANewFile,
    [
      [args: ["its create is slow"], expected: { isHeardOf: false; names: ["f", "new"]; isReadable: true }],
      [args: ["an earlier page made it"], expected: { isHeardOf: false; names: ["f", "new"]; isReadable: true }],
    ]
  >;

  /** Refused, it is dropped with the run made against it, and said in the console. Nothing is sent in its place. */
  export type Refused = Table<
    typeof dropWhatIsRefused,
    [
      [args: ["on its answer"], expected: Dropped],
      [args: ["by a reconnect"], expected: Dropped],
    ]
  >;
  type Dropped = {
    queued: 2;
    waiting: 0;
    has: 0;
    said: ["The server refused a snapshot, which is dropped: a snapshot of nothing describes nothing", "The server refused a run, which is dropped: no snapshot of that name"];
  };
}

declare namespace connect.whenAnswered {
  /** It is over once the last write made to a file so far is answered, however the server ruled. One made later is not waited for. */
  export type TheLastSoFar = Expect<
    Invoke<typeof waitForAnswers, []>,
    "=",
    { ofAFileWithNone: true; beforeTheAnswer: false; afterTheAnswer: true }
  >;
}

declare namespace connect.snapshot {
  /**
   * A SNAPSHOT ALWAYS REACHES THE SERVER, AND NAMES WHAT WAS ON SCREEN, however
   * long there is no connection, and if the page dies meanwhile: it is in the
   * outbox from the moment it is taken. It may be there before the saves it names,
   * whatever becomes of those: the file's, beside the file, or refused. So does the
   * run made against it. A page may die before its last save is in the outbox: the
   * note it leaves has that save. A save that this browser lost is still what the
   * snapshot names, and nothing else is said to have been on screen.
   */
  export type WithNoConnection = Table<
    typeof snapshotWithNoConnection,
    [
      [args: ["the connection is back", "nobody else saves"], expected: Exact<"the file's">],
      [args: ["the connection is back", "a classmate saves"], expected: Exact<"beside">],
      [args: ["the connection is back", "the file is made again"], expected: Exact<"refused">],
      [args: ["the page dies", "nobody else saves"], expected: Exact<"the file's">],
      [args: ["the page dies", "a classmate saves"], expected: Exact<"beside">],
      [args: ["the page dies", "the file is made again"], expected: Exact<"refused">],
      [args: ["the page dies before the last save is written down", "nobody else saves"], expected: Exact<"the file's">],
      [args: ["the page dies before the last save is written down", "a classmate saves"], expected: Exact<"beside">],
      [
        args: ["the browser loses the saves", "a classmate saves"],
        expected: { isOnDisk: true; names: "the last save"; screen: null; save: "never came"; run: "against it"; isLost: true; waiting: 0 },
      ],
    ]
  >;
  type Exact<Save extends string> = { isOnDisk: true; names: "the last save"; screen: "1\n2\n3\n"; save: Save; run: "against it"; isLost: false; waiting: 0 };
}

declare namespace connect.recordExecution {
  /** a run is kept against a snapshot, so it goes once the server has that: never ahead of one that has to be sent again */
  export type BehindItsSnapshot = Expect<
    Invoke<typeof runBehindAFailedSnapshot, []>,
    "=",
    ["snapshot", "snapshot", "execute"]
  >;
}
