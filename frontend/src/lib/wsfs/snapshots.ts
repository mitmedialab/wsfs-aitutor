/**
 * What the workspace looked like, and what running it produced: a snapshot
 * (`Workspace.snapshot`), a run recorded against one (`Workspace.recordExecution`),
 * and which transactions a snapshot names that only this client holds
 * (`Workspace.unsettled`).
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring` and hands
 * them out on the `Workspace` it returns.
 */
import type { ConfirmedView } from "./confirmed";
import type { Id, Metadata, Response, SubmittedRequest, Transaction } from "./contract";
import type * as effective from "./effective";
import { mint } from "./identity";
import { offset } from "./minted";
import type * as outbox from "./outbox";
import type { Options, Workspace } from "./types";
import type { Answers } from "./waiting";

/** How long a snapshot waits for the writes it names. See `snapshot`. */
const SNAPSHOT_WAIT_MS = 15_000;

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
  /** See `Answers.answeredTransactions`. */
  recordedTransactions: Answers["answeredTransactions"];
  waitUntilHeard: Answers["awaitAnswer"];
  /** Queue a transaction and send it: `submit` in `mutations.ts`. */
  submit: (request: SubmittedRequest) => Promise<Response>;
  /** One request that may outlive the page, and is not queued. */
  submitLeaving: (request: SubmittedRequest) => Promise<Response>;
  /** What `connect` was given: `snapshotWaitMs` is read from it for each snapshot. */
  options: Options;
};

/** Snapshots, runs and what is unsettled, over what `connect` lends. */
export const createRecorder = (
  wiring: Wiring,
): Pick<Workspace, "snapshot" | "recordExecution" | "unsettled"> => {
  const { confirmedView, view, queue, recordedTransactions, waitUntilHeard, submit, submitLeaving, options } =
    wiring;

  return {
    snapshot: (entries, { storedTransactions = new Map(), confirmedOnly = false } = {}) => {
      const transaction = mint();
      const ours = new Set<string>(storedTransactions.values());
      /** The newest write this client has made for an entry, if any. */
      const onScreen = (id: Id) =>
        confirmedOnly
          ? undefined
          : (storedTransactions.get(id) ?? queue.chain(id).at(-1)?.request.transaction);
      const seenVersions = entries
        .map((id) => (confirmedOnly ? confirmedView().get(id) : (confirmedView().get(id) ?? view().get(id))))
        .filter((metadata): metadata is Metadata => metadata !== undefined)
        .map((metadata) => ({
          id: metadata.id,
          name_version: metadata.name_version,
          parent_version: metadata.parent_version,
          deleted_version: metadata.deleted_version,
          content_version: onScreen(metadata.id) ?? metadata.content_version ?? null,
        }));
      type SeenVersion = (typeof seenVersions)[number];

      const sendSnapshot = (versions: SeenVersion[]) =>
        submit({
          op: "snapshot",
          transaction,
          /**
           * The transaction names an entry because every transaction does. A
           * snapshot is about the workspace rather than about one of them, so
           * this is the first it holds -- enough for the server to scope it,
           * and never read as the subject.
           */
          id: versions[0]?.id ?? transaction,
          entries: versions,
        } as SubmittedRequest);

      /** This client's own work, named here, that the server has not answered. */
      const unansweredVersions = [
        ...new Set(
          seenVersions
            .flatMap((one) => [
              one.name_version,
              one.parent_version,
              one.deleted_version,
              one.content_version,
            ])
            .filter(
              (version): version is string =>
                version !== null &&
                !recordedTransactions.has(version) &&
                (ours.has(version) || queue.find(version) !== undefined),
            ),
        ),
      ];
      // Nothing to wait for goes into the outbox at once, as it always did.
      if (unansweredVersions.length === 0) return { transaction, settled: sendSnapshot(seenVersions) };

      const within = options.snapshotWaitMs ?? SNAPSHOT_WAIT_MS;
      const settled = (async () => {
        const late = new Set<string>();
        await Promise.all(
          unansweredVersions.map(async (version) => {
            if (!(await waitUntilHeard(version, within))) late.add(version);
          }),
        );
        const knownVersions = seenVersions.flatMap((one): SeenVersion[] => {
          const where = [one.name_version, one.parent_version, one.deleted_version];
          // An entry the server has not heard of at all: nothing to name.
          if (where.some((version) => late.has(version))) return [];
          if (one.content_version !== null && late.has(one.content_version))
            return [{ ...one, content_version: confirmedView().get(one.id)?.content_version ?? null }];
          return [one];
        });
        return sendSnapshot(knownVersions);
      })();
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
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  runBehindAFailedSnapshot,
  snapshotBehindAWrite,
  snapshotConfirmedOnly,
  snapshotGivesUpWaiting,
  snapshotOfStored,
  snapshotWithNothingToWaitFor,
} from "./workspace.harness";

/**
 * What a snapshot names: the code on screen, which is this client's newest
 * write for each file, not the version the server has confirmed. Runs were
 * linked to, and the tutor was shown, the code before the student's last few
 * saves whenever those saves were still on their way.
 */
declare namespace connect.snapshot {
  /**
   * A write in flight is named, and the snapshot WAITS for its answer --
   * writes to a file go out on their own, and one overtaken would be named
   * before the server had heard of it. Refused, it is still named: the
   * server keeps a refused write and rebuilds it like any other.
   */
  export type BehindAWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["accepted"]>,
    "=",
    { beforeTheAnswer: ["write"]; after: ["write", "snapshot"]; namedVersion: "the write"; rejected: false }
  >;
  export type BehindARefusedWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["refused"]>,
    "=",
    { beforeTheAnswer: ["write"]; after: ["write", "snapshot"]; namedVersion: "the write"; rejected: false }
  >;

  /** What the caller just sent -- here a draft -- is named, and waited for. */
  export type StoredDraft = Expect<
    Invoke<typeof snapshotOfStored, []>,
    "=",
    { beforeTheAnswer: ["write"]; namedVersion: "the draft" }
  >;

  /** Nothing of this client's own unanswered: it goes into the outbox at once. */
  export type NothingToWaitFor = Expect<
    Invoke<typeof snapshotWithNothingToWaitFor, []>,
    "=",
    { op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;

  /** The fallback: what the server has confirmed, sent without waiting. */
  export type Fallback = Expect<
    Invoke<typeof snapshotConfirmedOnly, []>,
    "=",
    { op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;

  /**
   * The wait is bounded. A write still unanswered is named at the confirmed
   * version, and a file whose create was never answered is left out: late
   * and approximate is worth more than a snapshot that never goes.
   */
  export type GivesUpWaiting = Expect<
    Invoke<typeof snapshotGivesUpWaiting, []>,
    "=",
    { hasWaited: true; op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;
}

declare namespace connect.recordExecution {
  /** a run is kept against a snapshot, so it goes once the server has that: never ahead of one that has to be sent again */
  export type BehindItsSnapshot = Expect<
    Invoke<typeof runBehindAFailedSnapshot, []>,
    "=",
    ["snapshot", "snapshot", "execute"]
  >;
}
