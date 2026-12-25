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
 * It used to be worked out from the file's room alone, and a room does not
 * hear that its connection died, nor that a save was turned away. So it said
 * "Synced" for as long as the server was gone.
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
  /** The file's room is open, so what is on screen is the file and not this browser's last copy of it. */
  isOpen: boolean;
  /** The room has heard everything said while it was away. */
  isCaughtUp: boolean;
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
  why: "Still catching up with the server. What is on screen is the last copy this browser had, so it may change in a moment when the newer one arrives. That is this file's own history catching up, not somebody else's edit.",
};

const CATCHING_UP: State = {
  look: "working",
  label: "Catching up",
  why: "Your changes are saved. This is getting what others changed while the connection was away.",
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
  if (isLate(facts.unansweredSince)) return LATE;
  if (!facts.isOpen) return OPENING;
  if (facts.unansweredSince !== undefined) return SAVING;
  if (!facts.isCaughtUp) return CATCHING_UP;
  if (isLate(facts.cutOffSince)) return CUT_OFF;
  return SYNCED;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { label } from "./saved.harness";

declare namespace describe {
  /** Nothing outstanding is Synced; anything outstanding is not, and is Late after five seconds, room or no room. */
  export type OneRule = Table<
    typeof label,
    [
      [args: [{}], result: "Synced"],
      [args: [{ unansweredFor: 0 }], result: "Saving"],
      [args: [{ unansweredFor: 4_999 }], result: "Saving"],
      [args: [{ unansweredFor: 5_000 }], result: "Not saved yet"],
      [args: [{ isOpen: false }], result: "Syncing"],
      [args: [{ isOpen: false; unansweredFor: 1_000 }], result: "Syncing"],
      [args: [{ isOpen: false; unansweredFor: 5_000 }], result: "Not saved yet"],
    ]
  >;

  /** What others type not arriving is said only of a file that is saved, and not for a blip. */
  export type OthersLate = Table<
    typeof label,
    [
      [args: [{ isCaughtUp: false }], result: "Catching up"],
      [args: [{ cutOffFor: 1_000 }], result: "Synced"],
      [args: [{ cutOffFor: 5_000 }], result: "Saved, not live"],
      [args: [{ cutOffFor: 60_000; unansweredFor: 1_000 }], result: "Saving"],
      [args: [{ cutOffFor: 60_000; unansweredFor: 60_000 }], result: "Not saved yet"],
      [args: [{ replacedBy: null; unansweredFor: 60_000 }], result: "Not syncing"],
    ]
  >;
}
