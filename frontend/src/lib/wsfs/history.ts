/**
 * What one file has said, from both sides of the wire.
 *
 * The server holds what it accepted and what it declined; this client holds
 * what it has not managed to send. Neither half is the history, and the half
 * the server cannot see is the one a user most often wants -- somebody
 * offline asking where their work went is asking about the outbox.
 *
 * So the two are merged, queued work first, and a caller never has to know
 * there were two places to look.
 */
import type { Id, Standing, Transaction, Version_ } from "./contract";
import { isWrite, type SubmittedRequest } from "./contract";
import { readMintTime } from "./minted";
import type { Entry } from "./outbox";

/**
 * One thing a file has said, wherever it is recorded.
 *
 * FOUR standings, not the server's three. Queued work has not been decided
 * yet, so none of applied, draft or refused is true of it -- and it is the
 * one kind a user can still lose, which makes calling it something it is not
 * the worst available answer.
 */
export type HistoryVersion = Omit<Version_, "standing" | "size"> & {
  standing: Standing | "queued";
  /**
   * Null for queued work. The outbox holds its payload by digest and the
   * length of a delta is not the length of the file -- see the server's own
   * note on the same question.
   */
  size: number | null;
};

/**
 * A queued write, described as a version.
 *
 * `accepted_at` is null and says so: nobody has accepted it, and inventing a
 * time here would sort unsent work among work that landed. `minted_at` is real
 * -- it is when the user acted, which is the only clock an outbox has.
 */
const fromOutbox = (entry: Entry): HistoryVersion | undefined => {
  const request = entry.request as SubmittedRequest;
  if (!isWrite(request)) return undefined;
  return {
    transaction: request.transaction,
    at: {
      minted_at: readMintTime(request.transaction)?.toISOString() ?? null,
      offset: request.offset ?? null,
      accepted_at: null,
    },
    standing: "queued",
    kind: "text",
    size: null,
    why: null,
  };
};

/**
 * The two halves, queued first and each newest-first within itself.
 *
 * A transaction the server has now answered is dropped from the queued half
 * rather than shown twice: the outbox is emptied by the stream, and for the
 * moment between an answer and the event that carries it the same write is
 * in both places.
 */
export const mergeHistory = (
  outboxEntries: Entry[],
  entry: Id,
  versions: Version_[],
): HistoryVersion[] => {
  const answeredTransactions = new Set<Transaction>(versions.map((one) => one.transaction));
  const mine = outboxEntries
    .filter((item) => (item.request as SubmittedRequest).id === entry)
    .map(fromOutbox)
    .filter((one): one is HistoryVersion => one !== undefined)
    .filter((one) => !answeredTransactions.has(one.transaction))
    .reverse();
  return [...mine, ...versions.map((one): HistoryVersion => ({ ...one, size: one.size ?? null }))];
};

/**
 * Each write once, as what became of it. The server has a row for every time
 * it refused one, and a save that goes out again as its page goes (`rescue.ts`)
 * can be refused then, for overtaking the one in front of it, and be refused
 * again or taken on the next visit: several rows, one transaction.
 */
export const listOnce = (versions: HistoryVersion[]): HistoryVersion[] => {
  const taken = new Set(versions.filter((one) => one.standing === "applied").map((one) => one.transaction));
  const listed = new Set<Transaction>();
  return versions.filter(({ transaction, standing }) => {
    if (listed.has(transaction) || (taken.has(transaction) && standing !== "applied")) return false;
    return listed.add(transaction);
  });
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { mergeOneFile } from "./history.harness";

declare namespace mergeHistory {
  /**
   * Queued work first, newest first, as FOUR standings: queued writes are
   * "queued", with no size and no acceptance -- nobody has accepted them, and
   * inventing a time would sort unsent work among work that landed -- but a
   * real minted time, read from their v7 id. Then the server's, as it said.
   */
  export type QueuedFirst = Expect<
    Invoke<typeof mergeOneFile, []>,
    "=",
    [
      { transaction: "01a01976-a101-7000-8000-000000000002"; standing: "queued"; size: null; minted_at: "2026-08-19T10:00:00.001Z"; accepted_at: null },
      { transaction: "01a01976-a100-7000-8000-000000000001"; standing: "queued"; size: null; minted_at: "2026-08-19T10:00:00.000Z"; accepted_at: null },
      { transaction: "S-2"; standing: "applied"; size: 10; minted_at: null; accepted_at: "2026-08-19T09:00:00Z" },
      { transaction: "S-1"; standing: "refused"; size: null; minted_at: null; accepted_at: "2026-08-19T08:00:00Z" },
    ]
  >;

  /**
   * For the moment between an answer and the event that carries it, the same
   * write is in both places -- and shown once, as the server's.
   */
  export type WriteInBothPlaces = Expect<
    Invoke<typeof mergeOneFile, [alsoAnswered: true]>,
    "matches",
    [{ standing: "queued" }, { transaction: "01a01976-a100-7000-8000-000000000001"; standing: "applied" }, { transaction: "S-2" }, { transaction: "S-1" }]
  >;
}
