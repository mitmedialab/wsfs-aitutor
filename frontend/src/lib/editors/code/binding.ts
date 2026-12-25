/**
 * y-monaco's binding of an editor to a shared text, with carets and
 * selections kept by `places.ts`'s rule rather than its own.
 *
 * The library notes each editor's selection before a transaction and puts it
 * back after, in `_savedSelections`; only how it is noted is changed. It
 * offers no way to say so, hence reaching for its underscored members:
 * `twoPeopleTypeAtOneSpot` (`Editor.svelte`) is what fails if a new version
 * of it stops using them.
 */
import type { editor } from "monaco-editor";
import { MonacoBinding } from "y-monaco";
import type { Text } from "yjs";

import { placesOf } from "./places";

export class EditorBinding extends MonacoBinding {
  constructor(text: Text, model: editor.ITextModel, editors: Set<editor.IStandaloneCodeEditor>) {
    super(text, model, editors);
    this.doc.off("beforeAllTransactions", this._beforeTransaction);
    // The library's `destroy` takes off whatever `_beforeTransaction` is by then: this.
    this._beforeTransaction = () =>
      this.mux(() => {
        this._savedSelections = new Map();
        for (const each of editors) {
          const selection = each.getModel() === model ? each.getSelection() : null;
          if (!selection) continue;
          const [from, to] = [selection.getStartPosition(), selection.getEndPosition()].map((position) => model.getOffsetAt(position));
          this._savedSelections.set(each, { ...placesOf(text, from, to), direction: selection.getDirection() });
        }
      });
    this.doc.on("beforeAllTransactions", this._beforeTransaction);
  }
}
