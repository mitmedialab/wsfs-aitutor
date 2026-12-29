/**
 * Whether what is on screen is on the server, and the words for it: what the
 * editor's toolbar says (`SyncState.svelte`).
 *
 * ONE RULE. "Synced" is said only when everything on screen has reached the
 * server: the backend has answered for it, or Hocuspocus has it, which gives it to
 * the backend within seconds. Until then it is "Saving", quietly, because that is
 * what a healthy save looks like for the moment it takes. Once something has
 * waited longer than a healthy save ever does, it is "Not saved yet", and says
 * what to do about it. What the server refuses is "Not saved": nothing sends it
 * again by itself.
 *
 * WHAT A LABEL SAYS IS TRUE WHENEVER IT IS SHOWN, to somebody who may only read
 * as well, and of what a classmate typed as well as of one's own. Whether other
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
  /** The server would not take what is on screen, since when, and why if that can be said in a sentence for whoever typed it. */
  refusal: { since: number; why?: string } | undefined;
  /** The file's document is here, so what is on screen is more than its text as this browser last read it. */
  isOpen: boolean;
  /** The document has all that this browser has heard of. */
  isCaughtUp: boolean;
  /** Since when there has been something on screen that isn't in the file, and that this person, who may only read it, can't save. */
  notInFileSince: number | undefined;
  /** Since when nobody else's typing can arrive; undefined while it can. */
  cutOffSince: number | undefined;
  /** This person may read the file and not change it. */
  isReadonly: boolean;
  /** What the file became, when it stopped being the text on screen: its mime, or null for deleted. */
  replacedBy: string | null | undefined;
};

export type State = {
  label: string;
  /** What to do, said beside the label as far as there is room, and in the title. Only for what may take long: it is the first thing on screen as every file opens otherwise. */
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
      ? "This file was deleted. What is on screen is no longer part of it. Anything you type here is kept in its history."
      : `Something wrote ${mime} over this file. What is on screen is the text it held before. Anything you type here is kept in its history.`,
});

const describeRefusal = (why: string | undefined): State => ({
  look: "stuck",
  label: "Not saved",
  advice: "copy what you need",
  why:
    why === undefined
      ? "The server did not accept your last changes, so they are not in the file. They are sent again when you type something more."
      : `${why} So what is on screen can't be saved from here.`,
});

const LATE: State = {
  look: "late",
  label: "Not saved yet",
  advice: "keep this page open",
  why: "The server has not said that it has everything on screen. This page goes on trying by itself, at least every half minute, and this changes once it is saved. You can keep working.",
};

const SAVING: State = {
  look: "saving",
  label: "Saving",
  why: "The last changes are on their way to the server.",
};

const OPENING: State = {
  look: "working",
  label: "Syncing",
  why: "Getting this file from the server. You can type once it is here. What is on screen is its text as this browser last had it, and it may change in a moment.",
};

const CATCHING_UP: State = {
  look: "working",
  label: "Catching up",
  why: "Asking the server what this page has missed. What is on screen may change in a moment.",
};

const NOT_IN_FILE: State = {
  look: "cut-off",
  label: "Not all in the file",
  why: "Some of what is on screen is not in the file. You may only read this file, so it can't be saved from here.",
};

const CUT_OFF: State = {
  look: "cut-off",
  label: "Saved, not live",
  why: "What is on screen is saved, but the connection that shows people each other's typing is away. Others see your changes late, and you theirs. It reconnects by itself.",
};

const CUT_OFF_READING: State = {
  ...CUT_OFF,
  why: "What is on screen is in the file, but the connection that shows people each other's typing is away. You see what others type late. It reconnects by itself.",
};

const SYNCED: State = {
  look: "settled",
  label: "Synced",
  why: "Everything on screen has reached the server.",
};

/** What to say of an open file at `now`, the most pressing thing first. */
export const describe = (facts: Facts, now: number): State => {
  if (facts.replacedBy !== undefined) return describeReplacement(facts.replacedBy);
  const isLate = (since: number | undefined) => since !== undefined && now - since >= LATE_MS;
  if (!facts.isOpen) return OPENING;
  if (facts.refusal !== undefined) return describeRefusal(facts.refusal.why);
  if (isLate(facts.unansweredSince)) return LATE;
  if (facts.unansweredSince !== undefined) return SAVING;
  // Before catching up, which is tried again and again for as long as that lasts.
  if (isLate(facts.cutOffSince)) {
    if (facts.notInFileSince !== undefined) return NOT_IN_FILE;
    return facts.isReadonly ? CUT_OFF_READING : CUT_OFF;
  }
  if (!facts.isCaughtUp) return CATCHING_UP;
  if (isLate(facts.notInFileSince)) return NOT_IN_FILE;
  // It is about to be saved by somebody who can, as a rule.
  return facts.notInFileSince === undefined ? SYNCED : CATCHING_UP;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { label, speaksOfTheirChanges } from "./saved.harness";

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

  /** What the server refuses is said at once, however long it has been, and nothing says that it is sent again by itself. */
  export type Refused = Table<
    typeof label,
    [
      [args: [{ refusedFor: 0; unansweredFor: 0 }], result: "Not saved"],
      [args: [{ refusedFor: 60_000; unansweredFor: 60_000; cutOffFor: 60_000 }], result: "Not saved"],
      [args: [{ refusedFor: 60_000; replacedBy: null }], result: "Not syncing"],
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

  /** Somebody who may only read is told of text that no save has. Not at once, unless they are cut off: a classmate may be about to save it. */
  export type NotInTheFile = Table<
    typeof label,
    [
      [args: [{ notInFileFor: 4_999 }], result: "Catching up"],
      [args: [{ notInFileFor: 5_000 }], result: "Not all in the file"],
      [args: [{ notInFileFor: 60_000; cutOffFor: 60_000 }], result: "Not all in the file"],
      [args: [{ notInFileFor: 1_000; cutOffFor: 60_000 }], result: "Not all in the file"],
    ]
  >;

  /** Somebody who can't make any is told of no changes of theirs. */
  export type OfAReader = Table<
    typeof speaksOfTheirChanges,
    [
      [args: [{ cutOffFor: 60_000 }], result: true],
      [args: [{ cutOffFor: 60_000; isReadonly: true }], result: false],
    ]
  >;
}
