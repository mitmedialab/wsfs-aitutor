/** What the History dialog and its pane both say about a version. */
import { localize } from "../wsfs/minted";
import type { Origin } from "../wsfs/contract";
import type { HistoryVersion } from "../wsfs/history";

/** How versions are being looked at, kept while the dialog goes from one to the next. */
export type Look = {
  /** What the version held, or how it differs from another. */
  mode: "view" | "compare";
  /** What it is compared with: the file `now`, the version `before` it, or one by its transaction. */
  against: string;
  /** The text of a file that is otherwise drawn. */
  asText: boolean;
};

/**
 * When the USER acted, shown on the clock they were looking at.
 *
 * `minted_at` rather than `accepted_at`: after a week offline the two are days
 * apart, and the one a person recognizes is the moment they typed it. Falls
 * back to the server's only when the client said nothing. To the second:
 * somebody typing saves several versions a minute.
 */
export const when = (one: HistoryVersion) => {
  const stamp = localize(one.at);
  if (stamp !== undefined) return stamp.local.toUTCString().slice(0, 25);
  return one.at.accepted_at === null ? "just now" : new Date(one.at.accepted_at).toUTCString().slice(0, 25);
};

export const standingLabels: Record<HistoryVersion["standing"], string> = {
  queued: "not sent yet",
  applied: "saved",
  draft: "kept here",
  refused: "not accepted",
};

/** Where a version came from, in a word or two. */
export const originLabels: Record<Origin, string> = {
  typing: "typing",
  run: "run",
  question: "question",
  leaving: "leaving",
  write: "written",
  restore: "put back",
  tutor: "tutor",
  program: "program",
  merge: "merged typing",
};

/** Nothing of a version from before they said so. */
export const nameOrigin = (one: HistoryVersion): string | undefined => (one.origin ? originLabels[one.origin] : undefined);

/**
 * Whose a version is. What the tutor wrote is no one's own words, and what the
 * documents' host merged was on nobody's screen: that is nobody's, whatever it says.
 */
export const nameSaver = ({ origin, saved_by }: HistoryVersion): string | undefined =>
  !saved_by || origin === "merge" ? undefined : `${origin === "tutor" ? "for" : "by"} ${saved_by}`;

/** A version in a line: when, what became of it if the file never said it, where it came from, and whose it is. */
export const describeVersion = (one: HistoryVersion) =>
  [when(one), one.standing === "applied" ? undefined : standingLabels[one.standing], nameOrigin(one), nameSaver(one)].filter(Boolean).join(", ");

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `History.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { describeOne } from "./History.harness";

declare namespace describeVersion {
  /** Merged typing is never shown as a person's, and what the tutor wrote is for somebody and not by them. */
  export type WhereFromAndWhose = Table<
    typeof describeOne,
    [
      [args: [{ origin: "run"; saved_by: "ada" }], expected: "run, by ada"],
      [args: [{ origin: "tutor"; saved_by: "ada" }], expected: "tutor, for ada"],
      [args: [{ origin: "merge" }], expected: "merged typing"],
      [args: [{ origin: "merge"; saved_by: "ada" }], expected: "merged typing"],
      [args: [{ saved_by: "ada" }], expected: "by ada"],
      [args: [{ standing: "queued"; origin: "leaving" }], expected: "not sent yet, leaving"],
      [args: [{ standing: "refused"; origin: "question" }], expected: "not accepted, question"],
    ]
  >;
}
