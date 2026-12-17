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
 * KEPT IN THIS BROWSER, for this person: it is their choice about their own
 * work, and a choice remembered from yesterday is still theirs.
 */
const KEY = "tutor:changes-without-asking";

const stored = () => {
  try {
    return globalThis.localStorage?.getItem(KEY) === "true";
  } catch {
    return false;
  }
};

class Consent {
  #changesWithoutAsking = $state(stored());

  /** True when the tutor may change the student's files without a card to apply. */
  get changesWithoutAsking() {
    return this.#changesWithoutAsking;
  }

  set changesWithoutAsking(value: boolean) {
    this.#changesWithoutAsking = value;
    try {
      globalThis.localStorage?.setItem(KEY, String(value));
    } catch {
      // A browser that keeps nothing still has the choice for this page.
    }
  }
}

export const consent = new Consent();
