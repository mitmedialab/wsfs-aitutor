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
import { isSave, isWrite, NOT_SEEN, type SubmittedRequest } from "./contract";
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
 * A queued write or save, described as a version.
 *
 * `accepted_at` is null and says so: nobody has accepted it, and inventing a
 * time here would sort unsent work among work that landed. `minted_at` is real
 * -- it is when the user acted, which is the only clock an outbox has.
 */
const fromOutbox = (entry: Entry): HistoryVersion | undefined => {
  const request = entry.request as SubmittedRequest;
  if (!isWrite(request) && !isSave(request)) return undefined;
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
    origin: request.origin,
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
 *
 * NOT WHAT THE SERVER KEPT FOR ITS READER UNDER THE ID OF SOMEBODY ELSE'S VERSION
 * (SYNCING.md, rule 18): that is another text, and is listed beside it. The server
 * leaves out what became a version of the reader's own.
 */
export const listOnce = (versions: HistoryVersion[]): HistoryVersion[] => {
  const taken = new Set(versions.filter((one) => one.standing === "applied").map((one) => one.transaction));
  const listed = { version: new Set<Transaction>(), other: new Set<Transaction>() };
  return versions.filter(({ transaction, standing, kept }) => {
    const isVersion = standing === "applied";
    const alike = listed[isVersion ? "version" : "other"];
    if (alike.has(transaction) || (!isVersion && taken.has(transaction) && !kept)) return false;
    return alike.add(transaction);
  });
};

/** What tells a row of a history from every other: two may have one transaction. */
export const rowOf = ({ transaction, kept }: Pick<HistoryVersion, "transaction" | "kept">) => kept ?? transaction;

/**
 * What the file said before `version` was written: the newest one below it
 * that the server took. A draft or a refusal in between was never the file.
 * `undefined` when none is listed.
 */
export const versionBefore = (versions: HistoryVersion[], version: HistoryVersion): HistoryVersion | undefined =>
  versions.slice(versions.indexOf(version) + 1).find((one) => one.standing === "applied");

/**
 * Whether it is a save of the reader's own that was kept beside the file: what
 * their screen said, as somebody else had changed the file. Nobody else's are listed.
 */
export const isBeside = ({ standing, why }: Pick<HistoryVersion, "standing" | "why">) => standing === "draft" && why === NOT_SEEN;

/** How long one row of a history may stand for, from its first save to its last. */
const BURST = 2 * 60_000;

/** Whether a save took enough of the file away that somebody may come looking for what it said before. */
const isLoss = (before: number | null, after: number | null) =>
  before !== null && after !== null && before - after >= Math.max(20, before / 5);

/**
 * The versions gathered as a person would tell them apart, newest first, each
 * gathering newest first too. Somebody typing saves every second or so, and a
 * list of those is no list: one person's saves within {@link BURST} are one, as
 * long as they were made for the same reason. What was run, or asked about, is
 * looked for by that.
 *
 * WHAT WAS THERE JUST BEFORE A LOT WENT begins one of its own, however soon it
 * went: it is the version a history is most often opened for. So does
 * everything that is not a save: unsent work, a draft and a refusal are each
 * somebody's only copy.
 *
 * SAVES KEPT BESIDE THE FILE ARE GATHERED AMONG THEMSELVES, past the versions
 * between them, and those past them. When two type at once they alternate, and
 * each would be a row of its own.
 */
export const gatherBursts = (versions: HistoryVersion[]): HistoryVersion[][] => {
  const bursts: HistoryVersion[][] = [];
  /** The burst that the next version may belong to, and the next save kept beside. */
  let open: { version?: HistoryVersion[]; beside?: HistoryVersion[] } = {};
  const time = (one: HistoryVersion) => new Date(one.at.accepted_at ?? Number.NaN).getTime();
  for (const version of versions) {
    const row = version.standing === "applied" ? "version" : isBeside(version) ? "beside" : undefined;
    const burst = row && open[row];
    const [newest, after] = [burst?.[0], burst?.at(-1)];
    const isMore =
      newest !== undefined &&
      after !== undefined &&
      after.kind === version.kind &&
      after.saved_by === version.saved_by &&
      after.origin === version.origin &&
      time(newest) - time(version) <= BURST &&
      !isLoss(version.size, after.size);
    if (isMore) {
      burst!.push(version);
      continue;
    }
    const begun = [version];
    bursts.push(begun);
    open = row ? { ...open, [row]: begun } : {};
  }
  return bursts;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { gatherSaves, mergeOneFile, whatCameBefore } from "./history.harness";

declare namespace mergeHistory {
  /**
   * Queued work first, newest first, as FOUR standings: queued writes are
   * "queued", with no size and no acceptance -- nobody has accepted them, and
   * inventing a time would sort unsent work among work that landed -- but a
   * real minted time, read from their v7 id, and why they were made. Then the
   * server's, as it said.
   */
  export type QueuedFirst = Expect<
    Invoke<typeof mergeOneFile, []>,
    "=",
    [
      { transaction: "01a01976-a101-7000-8000-000000000002"; standing: "queued"; origin: "restore"; size: null; minted_at: "2026-08-19T10:00:00.001Z"; accepted_at: null },
      { transaction: "01a01976-a100-7000-8000-000000000001"; standing: "queued"; origin: null; size: null; minted_at: "2026-08-19T10:00:00.000Z"; accepted_at: null },
      { transaction: "S-2"; standing: "applied"; origin: "run"; size: 10; minted_at: null; accepted_at: "2026-08-19T09:00:00Z" },
      { transaction: "S-1"; standing: "refused"; origin: "typing"; size: null; minted_at: null; accepted_at: "2026-08-19T08:00:00Z" },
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

declare namespace versionBefore {
  /** The next one down that the server took: not a draft or a refusal, which never were the file; none before the first. */
  export type SkipsWhatWasNeverTheFile = Expect<
    Invoke<typeof whatCameBefore, []>,
    "=",
    { queued: "V-3"; "V-3": "V-1"; refused: "V-1"; draft: "V-1"; "V-1": null }
  >;
}

declare namespace gatherBursts {
  /** Saves as they were made, oldest first, and the rows they are listed as, newest first. */
  export type Rows = Table<
    typeof gatherSaves,
    [
      /** one person typing for a while is one row to every two minutes */
      [args: [saves: [["a", 0, 10], ["b", 1, 20], ["c", 90, 30], ["d", 130, 40]]], expected: ["d c", "b a"]],
      /** two people are never one row */
      [args: [saves: [["a", 0, 10], ["b", 1, 20, "ben"], ["c", 2, 30]]], expected: ["c", "b", "a"]],
      /** everything deleted by mistake, a second after it was typed: what it said is listed */
      [args: [saves: [["a", 0, 100], ["b", 1, 200], ["gone", 2, 0], ["d", 3, 5]]], expected: ["d gone", "b a"]],
      /** a word taken back is not a loss */
      [args: [saves: [["a", 0, 200], ["b", 1, 190]]], expected: ["b a"]],
      /** what was run is a row of its own, among what was only typed */
      [args: [saves: [["a", 0, 10], ["ran", 1, 12, "ada", "applied", "run"], ["c", 2, 14]]], expected: ["c", "ran", "a"]],
      /** what the server refused stands alone */
      [args: [saves: [["a", 0, 10], ["no", 1, 12, "ada", "refused"], ["c", 2, 14]]], expected: ["c", "no", "a"]],
      /** so does a draft that somebody asked for */
      [args: [saves: [["a", 0, 10], ["kept", 1, 12, "ada", "draft"], ["c", 2, 14]]], expected: ["c", "kept", "a"]],
      /** typed at once with a classmate: one row of what became the file's, one of what was kept beside it */
      [args: [saves: [["a", 0, 10], ["x", 1, 12, "", "beside"], ["b", 2, 14], ["y", 3, 16, "", "beside"], ["c", 4, 18]]], expected: ["c b a", "y x"]],
      /** what was kept beside before a lot of it went is listed */
      [args: [saves: [["x", 0, 200, "", "beside"], ["y", 1, 20, "", "beside"], ["z", 2, 25, "", "beside"]]], expected: ["z y", "x"]],
    ]
  >;
}
