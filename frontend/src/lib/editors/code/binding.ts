/**
 * An editor bound to a shared text: what is typed in one is in the other, at
 * once and at the same place.
 *
 * It began as y-monaco's `MonacoBinding`, and does as that did but for this:
 *
 * - **THE EDITOR SAYS WHAT THE TEXT SAYS after every change to it, whatever
 *   the change said it was.** The two are matched by offsets alone, so once
 *   they differ by a character, everything typed after it lands beside where
 *   it was typed: right on this screen, and wrong in the file and on everybody
 *   else's. A change is told as a list of what was kept, put in and taken out
 *   (`event.delta`), and Yjs works that out when it is first asked for. Whoever
 *   was told before this and wrote into the text from there (`Moves` in
 *   `json/moves.ts`, carrying typing into a card that was moved) has their
 *   writing in that list too, and is then told of as a change of its own: put
 *   in twice. So the list is followed only while it leads to what the text
 *   says.
 * - **IT SAYS IT WITH LINE FEEDS** (`line-ends.ts`). A model ends every line one
 *   way, so where the text has a "\r\n" the two would differ by a character for
 *   each. The text may have one when it is bound, or be given one later. That
 *   is only shown, and offsets are counted across it, until somebody types
 *   here: then it is taken out of the text first. They may write, and will
 *   store what they typed anyway. Neither can be said of anybody who only
 *   looks.
 * - Carets and selections are kept by `places.ts`'s rule.
 *
 * `ytext` and `monacoModel` keep the names y-monaco gave them. By them it is
 * known that a change came from an editor (`workspace/edits.ts`,
 * `notebook/model.ts`, `whiteboard/text-records.ts`).
 */
import type { editor, IDisposable, ISelection } from "monaco-editor";
import * as Y from "yjs";

import { commonEnds } from "../../common-ends";
import { fromShown, lineFeeds, toShown, useLineFeeds } from "../../line-ends";
import { placesOf, type Places } from "./places";

/** The model an editor is on, as far as binding it goes. */
export type BoundModel = Pick<
  editor.ITextModel,
  "getValue" | "getValueLength" | "setValue" | "setEOL" | "getOffsetAt" | "getPositionAt" | "applyEdits" | "onDidChangeContent" | "onWillDispose"
>;

/** `EndOfLineSequence.LF`, without loading monaco to say it. */
export const LINE_FEED = 0 as editor.EndOfLineSequence;

/** The editor, as far as keeping its selections goes: somebody can type in several places at once. */
export type BoundEditor = {
  getModel(): unknown;
  getSelections(): ISelection[] | null;
  setSelections(selections: ISelection[]): void;
};

export class EditorBinding {
  readonly ytext: Y.Text;
  readonly monacoModel: BoundModel;
  readonly #editor: BoundEditor;
  readonly #doc: Y.Doc;
  /** The editor's selections as they were before the change being made. */
  #selections: (Places & { isBackward: boolean })[] = [];
  /** What the text says, where that has other line ends than the editor. */
  #unlikeShown: string | undefined;
  /** One side is being brought to the other, which is not to be brought back. */
  #isPassingOn = false;
  readonly #listeners: IDisposable[];

  constructor(text: Y.Text, model: BoundModel, boundEditor: BoundEditor) {
    if (text.doc === null) throw new Error("Cannot bind an editor to a Y.Text that is not in a document");
    this.ytext = text;
    this.monacoModel = model;
    this.#editor = boundEditor;
    this.#doc = text.doc;
    const now = this.#read();
    if (model.getValue() !== now) model.setValue(now);
    // A model leaves out a byte order mark that it is given at the start.
    if (!this.#says(now)) this.#correct(now);
    model.setEOL(LINE_FEED);
    this.#doc.on("beforeAllTransactions", this.#noteSelections);
    text.observe(this.#show);
    this.#listeners = [model.onDidChangeContent(this.#share), model.onWillDispose(() => this.destroy())];
  }

  destroy() {
    for (const listener of this.#listeners) listener.dispose();
    this.ytext.unobserve(this.#show);
    this.#doc.off("beforeAllTransactions", this.#noteSelections);
  }

  /** Do `pass`, unless this is the other side hearing of what it is doing. */
  #passOn(pass: () => void) {
    if (this.#isPassingOn) return;
    this.#isPassingOn = true;
    try {
      pass();
    } finally {
      this.#isPassingOn = false;
    }
  }

  /** What the editor is to say: the text, with line feeds. */
  #read(): string {
    const said = this.ytext.toString();
    const shown = lineFeeds(said);
    this.#unlikeShown = shown === said ? undefined : said;
    return shown;
  }

  #noteSelections = () =>
    this.#passOn(() => {
      const { monacoModel: model } = this;
      const selections = this.#editor.getModel() === model ? this.#editor.getSelections() : null;
      const offsetIn = (lineNumber: number, column: number) => {
        const shown = model.getOffsetAt({ lineNumber, column });
        return this.#unlikeShown === undefined ? shown : fromShown(this.#unlikeShown, shown);
      };
      this.#selections = (selections ?? []).map((selection) => {
        const start = offsetIn(selection.selectionStartLineNumber, selection.selectionStartColumn);
        const caret = offsetIn(selection.positionLineNumber, selection.positionColumn);
        return { ...placesOf(this.ytext, Math.min(start, caret), Math.max(start, caret)), isBackward: caret < start };
      });
    });

  /** The text changed: the editor is to show it. */
  #show = (event: Y.YTextEvent) =>
    this.#passOn(() => {
      const wasLikeShown = this.#unlikeShown === undefined;
      const now = this.#read();
      // It may already: whatever changed the text in answer to a change is in the list of that one.
      if (!this.#says(now)) {
        // The list counts in the text, before the change and after it.
        if (wasLikeShown && this.#unlikeShown === undefined) this.#follow(event.delta);
        if (!this.#says(now)) this.#correct(now);
      }
      this.#putBackSelections();
    });

  #says(text: string): boolean {
    const { monacoModel: model } = this;
    return model.getValueLength() === text.length && model.getValue() === text;
  }

  #follow(delta: Y.YTextEvent["delta"]) {
    let at = 0;
    for (const one of delta) {
      if (one.retain !== undefined) at += one.retain;
      else if (one.delete !== undefined) this.#replace(at, one.delete, "");
      else if (typeof one.insert === "string") {
        this.#replace(at, 0, one.insert);
        at += one.insert.length;
      }
    }
  }

  /** Make the editor say `now`, by the one stretch in which it does not. */
  #correct(now: string) {
    const shown = this.monacoModel.getValue();
    const { start, end } = commonEnds(shown, now);
    this.#replace(start, shown.length - end - start, now.slice(start, now.length - end));
  }

  #replace(at: number, length: number, text: string) {
    const { monacoModel: model } = this;
    const [from, to] = [model.getPositionAt(at), model.getPositionAt(at + length)];
    const range = { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column };
    model.applyEdits([{ range, text }]);
  }

  #putBackSelections() {
    if (this.#editor.getModel() !== this.monacoModel) return;
    const found = this.#selections.flatMap(({ start, end, isBackward }) => {
      const [first, last] = [this.#positionOf(start), this.#positionOf(end)];
      if (!first || !last) return [];
      const [from, caret] = isBackward ? [last, first] : [first, last];
      return {
        selectionStartLineNumber: from.lineNumber,
        selectionStartColumn: from.column,
        positionLineNumber: caret.lineNumber,
        positionColumn: caret.column,
      };
    });
    if (found.length > 0) this.#editor.setSelections(found);
  }

  /** Where a place in the text is on the screen now. */
  #positionOf(place: Places["start"]) {
    const found = Y.createAbsolutePositionFromRelativePosition(place, this.#doc);
    if (found?.type !== this.ytext) return undefined;
    return this.monacoModel.getPositionAt(this.#unlikeShown === undefined ? found.index : toShown(this.#unlikeShown, found.index));
  }

  /** The editor changed: the text is to say it. */
  #share = ({ changes, isEolChange }: editor.IModelContentChangedEvent) =>
    this.#passOn(() => {
      // Told as the whole text replaced, which would take everybody's typing out and put it back.
      if (isEolChange) return this.monacoModel.setEOL(LINE_FEED);
      // By itself, so that an undo doesn't bring them back.
      if (this.#unlikeShown !== undefined) useLineFeeds(this.ytext);
      this.#doc.transact(() => {
        // The last first, so that each is where the others were made too.
        for (const { rangeOffset, rangeLength, text } of [...changes].sort((one, other) => other.rangeOffset - one.rangeOffset)) {
          this.ytext.delete(rangeOffset, rangeLength);
          this.ytext.insert(rangeOffset, text);
        }
      }, this);
      // Somebody may have written into the text in answer to that, which `#show` was not there to hear.
      const now = this.#read();
      if (!this.#says(now)) this.#correct(now);
    });
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. Monaco's own text buffer, with a
// stand-in for the editor around it: see `binding.harness.ts`.
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { answerTyping, changeLineEnds, hearWithManyCarets, typeAfterAMark, typeAmongOtherLineEnds, typeInAMovedCard } from "./binding.harness";

declare namespace EditorBinding {
  /**
   * A deck with its text open beside it, and somebody typing in a card as
   * this person moves it: the text pane says what the file does, whichever of
   * the two was opened first, and what is typed there next goes in where it
   * is typed. It said the classmate's words twice, and the next ones went
   * into the middle of a key.
   */
  export type MovedCard = Table<
    typeof typeInAMovedCard,
    [
      [args: ["the text"], expected: { cards: ["b: The nucleus, in eukaryotes", "a: Mitochondria (ATP)"]; isInStep: true; caretAfter: "Mitochondria" }],
      [args: ["the deck"], expected: { cards: ["b: The nucleus, in eukaryotes", "a: Mitochondria (ATP)"]; isInStep: true; caretAfter: "Mitochondria" }],
    ]
  >;

  /** What is written into the text in answer to a key pressed in the editor is on the screen too. */
  export type AnsweredWhileTyping = Expect<Invoke<typeof answerTyping, []>, "=", { screen: "# seen\nab"; file: "# seen\nab" }>;

  /**
   * A text with a "\r" in it is shown with line feeds, the caret stays by its
   * word, and nothing is written for that. What is typed then goes in where it
   * is typed, with every "\r" out of the way, and an undo takes back the typing
   * alone. Each letter used to go in a place too early for every line above.
   */
  export type OtherLineEnds = Table<
    typeof typeAmongOtherLineEnds,
    [
      [args: ["before it is bound"], expected: AmongOtherLineEnds],
      [args: ["while it is open"], expected: AmongOtherLineEnds],
    ]
  >;
  type AmongOtherLineEnds = {
    seen: { screen: "# zero\none\ntwo\nthree|\nfour\n"; writes: 0 };
    typed: { screen: "# zero\none\ntwo\nthree!|\nfour\n"; isInStep: true };
    thinned: { screen: "# zero\none\nthree!|\nfour\n"; isInStep: true };
    undone: { screen: "# zero\none\nthree|\nfour\n"; isInStep: true };
  };

  /** Somebody who types in several places at once goes on in all of them when a classmate's key arrives. */
  export type ManyCarets = Expect<Invoke<typeof hearWithManyCarets, []>, "=", ["1", "2", "3"]>;

  /** A byte order mark counts as a character here as it does in the text: the first key went in one place too early. */
  export type ByteOrderMark = Expect<Invoke<typeof typeAfterAMark, []>, "=", { file: "\ufefftotals = 1\n"; isInStep: true }>;

  /** An editor doesn't change its line ends, which would replace all of the text. */
  export type KeepsLineFeeds = Expect<Invoke<typeof changeLineEnds, []>, "=", { screen: "one\ntwo\n"; file: "one\ntwo\n"; writes: 0 }>;
}
