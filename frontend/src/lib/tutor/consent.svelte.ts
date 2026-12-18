/**
 * Whether the student lets the tutor change their files without asking.
 *
 * THE STUDENT'S FILES ARE THEIRS TO WRITE. By default every change the tutor
 * makes to them -- an edit to code, a new file, a change to a document, a
 * drawing on the board -- is a card the student applies or dismisses
 * (`ProposedChange.svelte`, `ProposedAction.svelte`). A student who would
 * rather the tutor just did it turns this on, and the same changes are made
 * as the tutor makes them, each still one step to undo. The tutor's own
 * folders (`/tutor`, `/memory`) are its own, and need no consent.
 *
 * THE ACTIVITY SAYS WHETHER THERE IS A CHOICE. Its tutor settings
 * (`backend/routes/tutor_settings.py`) say what the tutor may do with the
 * work: `never` (it is not offered the tools at all), `offer` (always a
 * card), or `offer_or_apply` (a card, or made at once if the student chose
 * so here). The page tells this object which, as the workspace loads;
 * anything but `offer_or_apply` keeps every change a card, whatever was
 * chosen, and hides the switch.
 *
 * KEPT IN THIS BROWSER, for this person: it is their choice about their own
 * work, and a choice remembered from yesterday is still theirs. A course
 * that says `offer` today does not erase it; the choice comes back where it
 * applies.
 */
const KEY = "tutor:changes-without-asking";

/** What the activity lets the tutor do with the student's work. */
export type Changes = "never" | "offer" | "offer_or_apply";

const readStoredChoice = () => {
  try {
    return globalThis.localStorage?.getItem(KEY) === "true";
  } catch {
    return false;
  }
};

/**
 * Whether a change is made without a card: only where the activity offers
 * the choice, and the student made it.
 */
export const withoutAsking = (changes: Changes, choice: boolean): boolean =>
  changes === "offer_or_apply" && choice;

class Consent {
  #choice = $state(readStoredChoice());

  /**
   * What the activity allows, as the server sent it with the workspace.
   *
   * `offer_or_apply` until told otherwise, which is the server's own default
   * (`DEFAULTS`): a page that never says keeps the behavior it always had.
   */
  changes = $state<Changes>("offer_or_apply");

  /** Whether the student has a choice to make here: the switch is drawn only then. */
  get offered() {
    return this.changes === "offer_or_apply";
  }

  /** True when the tutor may change the student's files without a card to apply. */
  get changesWithoutAsking() {
    return withoutAsking(this.changes, this.#choice);
  }

  set changesWithoutAsking(value: boolean) {
    this.#choice = value;
    try {
      globalThis.localStorage?.setItem(KEY, String(value));
    } catch {
      // A browser that keeps nothing still has the choice for this page.
    }
  }
}

export const consent = new Consent();

import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace withoutAsking {
  /** the student's choice counts only where the activity offers one */
  export type ByActivity = Table<
    typeof withoutAsking,
    [
      [args: ["offer_or_apply", true], expected: true],
      [args: ["offer_or_apply", false], expected: false],
      [args: ["offer", true], expected: false],
      [args: ["never", true], expected: false],
    ]
  >;
}
