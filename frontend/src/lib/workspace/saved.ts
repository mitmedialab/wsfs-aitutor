/**
 * Whether what is on screen is on the server, and the words for it: what the
 * editor's toolbar says (`SyncState.svelte`).
 *
 * ONE RULE. "Synced" is said only when the server has answered for everything
 * on screen. Until then it is "Saving", quietly, because that is what a
 * healthy save looks like for the moment it takes. Once something has waited
 * longer than a healthy save ever does, it is "Not saved yet", and says what
 * to do about it.
 *
 * Hocuspocus has no part in "Synced", which is about this person's own saves:
 * each is kept by the server exactly as it was on screen. Whether other
 * people's typing arrives is said apart ("Saved, not live").
 */

/**
 * How long the oldest unanswered typing may wait before it is worth saying.
 *
 * A save goes two seconds after the first key at the latest, and is answered
 * well within the next. A server that turns one away is asked again after
 * half a second, then one, so a single hiccup stays under this too.
 */
export const LATE_MS = 5_000;

/** What the toolbar is told about an open file. */
export type Facts = {
  /**
   * When the oldest thing on screen that the server has not answered for was
   * typed; undefined when it has answered for all of it.
   */
  unansweredSince: number | undefined;
  /** The file's document is here, so what is on screen is more than its text as this browser last read it. */
  isOpen: boolean;
  /** The document has all that this browser has heard of. */
  isCaughtUp: boolean;
  /** Since when there has been something on screen that isn't in the file, and that this person, who may only read it, can't save. */
  notInFileSince: number | undefined;
  /** Since when nobody else's typing can arrive; undefined while it can. */
  cutOffSince: number | undefined;
  /** What the file became, when it stopped being the text on screen: its mime, or null for deleted. */
  replacedBy: string | null | undefined;
};

export type State = {
  label: string;
  /** What to do, said beside the label rather than in its title. */
  advice?: string;
  why: string;
  /**
   * How it is drawn. `settled` and `saving` look alike, so that the ordinary
   * run of typing and pausing draws nobody's eye.
   */
  look: "settled" | "saving" | "working" | "late" | "cut-off" | "stuck";
};

const describeReplacement = (mime: string | null): State => ({
  look: "stuck",
  label: "Not syncing",
  why:
    mime === null
      ? "This file was deleted. What is on screen is no longer being saved."
      : `Something wrote ${mime} over this file. What is on screen is the text it held before, and is no longer being saved.`,
});

const LATE: State = {
  look: "late",
  label: "Not saved yet",
  advice: "keep this page open",
  why: "The server has not answered for your last changes. They are sent again by themselves, at least every half minute, and this says Synced once they are saved. You can keep working.",
};

const SAVING: State = {
  look: "saving",
  label: "Saving",
  why: "Your last changes are on their way to the server.",
};

const OPENING: State = {
  look: "working",
  label: "Syncing",
  advice: "you can type once the file is here",
  why: "Getting this file from the server. What is on screen is its text as this browser last had it, and it may change in a moment.",
};

const CATCHING_UP: State = {
  look: "working",
  label: "Catching up",
  why: "Your changes are saved. This is getting what others changed while the connection was away.",
};

const NOT_IN_FILE: State = {
  look: "cut-off",
  label: "Not all in the file",
  why: "Some of what is on screen was typed and never saved. You may only read this file, so it can't be saved from here.",
};

const CUT_OFF: State = {
  look: "cut-off",
  label: "Saved, not live",
  why: "Your changes are saved, but the connection that shows people each other's typing is away. Others see yours late, and you theirs. It reconnects by itself.",
};

const SYNCED: State = {
  look: "settled",
  label: "Synced",
  why: "What is on screen is what the server has.",
};

/** What to say of an open file at `now`, the most pressing thing first. */
export const describe = (facts: Facts, now: number): State => {
  if (facts.replacedBy !== undefined) return describeReplacement(facts.replacedBy);
  const isLate = (since: number | undefined) => since !== undefined && now - since >= LATE_MS;
  if (!facts.isOpen) return OPENING;
  if (isLate(facts.unansweredSince)) return LATE;
  if (facts.unansweredSince !== undefined) return SAVING;
  // Before catching up, which is tried again and again for as long as that lasts.
  if (isLate(facts.cutOffSince) && !isLate(facts.notInFileSince)) return CUT_OFF;
  if (!facts.isCaughtUp) return CATCHING_UP;
  if (isLate(facts.notInFileSince)) return NOT_IN_FILE;
  return SYNCED;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { label } from "./saved.harness";

declare namespace describe {
  /** Nothing outstanding is Synced; anything outstanding is not, and is Late after five seconds. A file that can't be typed in yet says so first. */
  export type OneRule = Table<
    typeof label,
    [
      [args: [{}], result: "Synced"],
      [args: [{ unansweredFor: 0 }], result: "Saving"],
      [args: [{ unansweredFor: 4_999 }], result: "Saving"],
      [args: [{ unansweredFor: 5_000 }], result: "Not saved yet"],
      [args: [{ isOpen: false }], result: "Syncing"],
      [args: [{ isOpen: false; unansweredFor: 1_000 }], result: "Syncing"],
      [args: [{ isOpen: false; unansweredFor: 5_000 }], result: "Syncing"],
    ]
  >;

  /** What others type not arriving is said only of a file that is saved, and not for a blip. */
  export type OthersLate = Table<
    typeof label,
    [
      [args: [{ isCaughtUp: false }], result: "Catching up"],
      [args: [{ cutOffFor: 1_000 }], result: "Synced"],
      [args: [{ cutOffFor: 5_000 }], result: "Saved, not live"],
      [args: [{ cutOffFor: 60_000; isCaughtUp: false }], result: "Saved, not live"],
      [args: [{ cutOffFor: 60_000; unansweredFor: 1_000 }], result: "Saving"],
      [args: [{ cutOffFor: 60_000; unansweredFor: 60_000 }], result: "Not saved yet"],
      [args: [{ replacedBy: null; unansweredFor: 60_000 }], result: "Not syncing"],
    ]
  >;

  /** Somebody who may only read is told of text that no save has, but not of what a classmate is typing. */
  export type NotInTheFile = Table<
    typeof label,
    [
      [args: [{ notInFileFor: 4_999 }], result: "Synced"],
      [args: [{ notInFileFor: 5_000 }], result: "Not all in the file"],
    ]
  >;
}
