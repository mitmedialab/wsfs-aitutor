/**
 * Undo and redo for an editor bound to a shared text: this editor's own
 * edits, taken back where they are now.
 *
 * MONACO'S OWN UNDO CANNOT DO THIS. It keeps each edit as offsets into the
 * text as it was, and the binding puts everybody else's edits into the model
 * off the undo stack (`applyEdits`), as it must, or Ctrl+Z would take back
 * other people's typing. So once anything lands above the caret -- a
 * collaborator's typing, a molecule's tidy, a JSON settle -- Ctrl+Z puts the
 * inverse of the last edit at the old offset, in the middle of text that was
 * never this person's. In a browser: "line three XYZ", somebody types
 * "AAAA " at the top, Ctrl+Z, and the file says "line e XYZ".
 *
 * A `Y.UndoManager` holds edits as the characters themselves. Tracking only
 * the binding's own transactions, it takes back exactly what was typed in
 * this editor, wherever that is now, and nothing anybody or anything else
 * did. So a tidy (`lib/editors/molecule/tidy.ts`) is never undone by somebody's later
 * Ctrl+Z, and what a tidy took out never comes back by one: an undo restores
 * only what this editor's own edits removed.
 *
 * `Editor.svelte` makes one per binding and sends Ctrl+Z, Ctrl+Y and
 * Ctrl+Shift+Z here; `UserEdits` reports what it does as the person's
 * `undid` and `redid`, so it is stored like typing.
 */
import * as Y from "yjs";

/** One editor's undo history over a shared text. See the top of this file. */
export class SharedUndo {
  readonly text: Y.Text;
  readonly #manager: Y.UndoManager;

  /**
   * `origin` is what the editor's own writes carry: its `EditorBinding`.
   * Consecutive edits within half a second are one step, as `Y.UndoManager`
   * groups them; `stopCapturing` ends a step sooner.
   */
  constructor(text: Y.Text, origin: unknown) {
    this.text = text;
    this.#manager = new Y.UndoManager(text, { trackedOrigins: new Set([origin]) });
  }

  /**
   * Take back this editor's last edit that is still there. Answers where in
   * the text it happened, for the caret, or undefined when there was nothing
   * to take back.
   */
  undo(): number | undefined {
    return this.#where(() => this.#manager.undo());
  }

  /** Make again what `undo` took back. Answers as `undo` does. */
  redo(): number | undefined {
    return this.#where(() => this.#manager.redo());
  }

  /** The next edit starts a step of its own: the caret moved, or an edit must be one step. */
  stopCapturing() {
    this.#manager.stopCapturing();
  }

  destroy() {
    this.#manager.destroy();
  }

  /** Where the text changed while `act` ran: the end of the last insertion, or where the last deletion was. */
  #where(act: () => unknown): number | undefined {
    let at: number | undefined;
    const recordChange = (event: Y.YTextEvent) => {
      let index = 0;
      for (const op of event.delta) {
        if (op.retain !== undefined) index += op.retain;
        else if (typeof op.insert === "string") at = index += op.insert.length;
        else if (op.delete !== undefined) at = index;
      }
    };
    this.text.observe(recordChange);
    try {
      return act() === null ? undefined : at;
    } finally {
      this.text.unobserve(recordChange);
    }
  }
}

/**
 * Whether a Yjs transaction origin is a `SharedUndo`'s history taking back,
 * or redoing, edits that `isMine` says were made here -- and which. What
 * `UserEdits` asks to tell a person's Ctrl+Z from somebody else's edit.
 *
 * Structural rather than `instanceof`, as `bindsModel` in
 * `workspace/edits.ts` is, for the same reason.
 */
export const detectUndoStep = (origin: unknown, isMine: (candidate: unknown) => boolean): "undid" | "redid" | undefined => {
  if (typeof origin !== "object" || origin === null || !("trackedOrigins" in origin)) return undefined;
  const { trackedOrigins, undoing, redoing } = origin as { trackedOrigins: unknown; undoing?: boolean; redoing?: boolean };
  if (!(trackedOrigins instanceof Set) || ![...trackedOrigins].some(isMine)) return undefined;
  return undoing ? "undid" : redoing ? "redid" : undefined;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. Two copies of one text in memory,
// and an editor stood in for by its binding's transactions: see `undo.harness.ts`.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { tidyOwnBondThenUndo, tidyThenUndo, undoAfterSomebodyTypesAbove } from "./undo.harness";

declare namespace SharedUndo {
  /**
   * Ctrl+Z after somebody else typed above takes back this person's edit
   * where it is now -- not the characters that now sit where it used to be
   * -- and answers where that was, for the caret.
   */
  export type WhereItIsNow = Expect<
    Invoke<typeof undoAfterSomebodyTypesAbove, []>,
    "=",
    { mine: "AAAA line one\nline two\nline three\n"; theirs: "AAAA line one\nline two\nline three\n"; at: 33 }
  >;

  /**
   * A tidy is never undone by somebody's later Ctrl+Z: undoing and redoing
   * the person's S over an O steps through that and only that, and the
   * dangling bond the tidier took out stays out, in both copies.
   */
  export type NeverTheTidy = Expect<
    Invoke<typeof tidyThenUndo, []>,
    "=",
    {
      hasDanglingBond: true;
      before: { oxygen: "S"; race1: false; same: true };
      afterUndo: { oxygen: "O"; race1: false; same: true };
      afterRedo: { oxygen: "S"; race1: false; same: true };
      afterSecondUndo: { oxygen: "O"; race1: false; same: true };
    }
  >;

  /**
   * What a tidy took out does not come back by an undo, even when it was the
   * person's own typing: with nothing of theirs left to take back, Ctrl+Z
   * does nothing.
   */
  export type NothingBack = Expect<
    Invoke<typeof tidyOwnBondThenUndo, []>,
    "=",
    { hasTidied: true; undoResult: "nothing"; bondBack: false }
  >;
}
