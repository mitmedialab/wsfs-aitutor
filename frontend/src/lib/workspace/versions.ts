/** What the History dialog and its pane both say about a version. */
import { localize } from "../wsfs/minted";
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

/** A version in a line: when, and who saved it, or what became of it when nobody did. */
export const describeVersion = (one: HistoryVersion) =>
  `${when(one)}${one.standing !== "applied" ? `, ${standingLabels[one.standing]}` : one.saved_by ? `, by ${one.saved_by}` : ""}`;
