/**
 * What `binding.ts`'s tests call: an editor bound to a shared text. Its lines
 * and offsets are Monaco's own (`PieceTreeTextBuffer`, which ends every line
 * of a file one way, whatever is put into it); the model and the editor around
 * that are stand-ins. Imported by `binding.ts` as a type only.
 */
import { Range } from "@codingame/monaco-vscode-api/vscode/vs/editor/common/core/range";
import { PieceTreeTextBufferBuilder } from "@codingame/monaco-vscode-api/vscode/vs/editor/common/model/pieceTreeTextBuffer/pieceTreeTextBufferBuilder";
import type { ISelection } from "monaco-editor";
import * as Y from "yjs";

import { JsonDocument, layout } from "../../json/document";
import { DECK, type Deck } from "../cards/format";
import { EditorBinding, type BoundModel } from "./binding";
import { SharedUndo } from "./undo";

const createBuffer = (text: string) => {
  const builder = new PieceTreeTextBufferBuilder();
  builder.acceptChunk(text);
  return builder.finish().create(1 /* DefaultEndOfLine.LF */).textBuffer;
};

/** An editor that says `source`. A caret not put back after an edit stays at the line and column it was at. */
export const createEditor = (source: string) => {
  const listeners = new Set<Parameters<BoundModel["onDidChangeContent"]>[0]>();
  let buffer = createBuffer(source);
  const whole = () => new Range(1, 1, buffer.getLineCount(), buffer.getLineLength(buffer.getLineCount()) + 1);
  const tell = (event: object) => listeners.forEach((listener) => listener(event as never));
  const model = {
    getValue: () => buffer.getValueInRange(whole(), 0),
    getValueLength: () => buffer.getValueLengthInRange(whole(), 0),
    setValue: (text: string) => {
      const rangeLength = model.getValueLength();
      buffer = createBuffer(text);
      selection = at(0, 0);
      tell({ changes: [{ rangeOffset: 0, rangeLength, text }] });
    },
    getEOL: () => buffer.getEOL(),
    setEOL: (sequence: 0 | 1) => {
      const next = sequence === 0 ? "\n" : "\r\n";
      if (buffer.getEOL() === next) return;
      const rangeLength = model.getValueLength();
      buffer.setEOL(next);
      // As Monaco tells of it: all of the text, replaced.
      tell({ changes: [{ rangeOffset: 0, rangeLength, text: model.getValue() }], isEolChange: true });
    },
    getOffsetAt: ({ lineNumber, column }: { lineNumber: number; column: number }) => buffer.getOffsetAt(lineNumber, column),
    getPositionAt: (offset: number) => buffer.getPositionAt(offset),
    applyEdits: (edits: { range: unknown; text: string }[]) => {
      const { changes } = buffer.applyEdits(edits.map(({ range, text }) => ({ range: Range.lift(range as Range), text })) as never, false, false);
      tell({ changes });
    },
    onDidChangeContent: (listener: Parameters<BoundModel["onDidChangeContent"]>[0]) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    onWillDispose: () => ({ dispose: () => {} }),
  };
  const at = (from: number, to: number): ISelection => {
    const [start, caret] = [model.getPositionAt(from), model.getPositionAt(to)];
    return {
      selectionStartLineNumber: start.lineNumber,
      selectionStartColumn: start.column,
      positionLineNumber: caret.lineNumber,
      positionColumn: caret.column,
    };
  };
  let selection = at(0, 0);
  let others: ISelection[] = [];
  const offsets = () => ({
    start: model.getOffsetAt({ lineNumber: selection.selectionStartLineNumber, column: selection.selectionStartColumn }),
    caret: model.getOffsetAt({ lineNumber: selection.positionLineNumber, column: selection.positionColumn }),
  });
  const editor = {
    getModel: () => model,
    getSelections: () => [selection, ...others],
    setSelections: ([first, ...rest]: ISelection[]) => void ([selection, others] = [first!, rest]),
  };
  return {
    model: model as typeof model & BoundModel,
    editor,
    /** Select what is between two offsets, or put the caret at one. */
    select: (from: number, to = from) => void (selection = at(from, to)),
    /** Put one more caret at an offset. */
    addCaret: (offset: number) => void others.push(at(offset, offset)),
    /** Every caret and selection, as offsets: the first is the one that `type` types at. */
    places: () =>
      [selection, ...others].map((one) => [
        model.getOffsetAt({ lineNumber: one.selectionStartLineNumber, column: one.selectionStartColumn }),
        model.getOffsetAt({ lineNumber: one.positionLineNumber, column: one.positionColumn }),
      ]),
    /** Press keys, one after another. */
    type: (keys: string) => {
      for (const key of keys) {
        const { start, caret } = offsets();
        const [from, to] = [Math.min(start, caret), Math.max(start, caret)];
        const [first, last] = [model.getPositionAt(from), model.getPositionAt(to)];
        model.applyEdits([{ range: new Range(first.lineNumber, first.column, last.lineNumber, last.column), text: key }]);
        selection = at(from + key.length, from + key.length);
      }
    },
    /** The text on screen, with the caret in it as `|`. */
    show: () => {
      const { caret } = offsets();
      const text = model.getValue();
      return `${text.slice(0, caret)}|${text.slice(caret)}`;
    },
  };
};

/** An editor as `Editor.svelte` binds one, to `text`. */
export const bind = (text: Y.Text, shown = text.toString()) => {
  const one = createEditor(shown);
  const binding = new EditorBinding(text, one.model, one.editor);
  return { ...one, binding };
};

const card = (id: string, front: string, back: string) => ({ id, front, back, hint: "", box: 1, seen: 0, missed: 0, by: "" });

/**
 * A deck and, beside it, its text. A classmate types in a card as this person
 * moves it to the top. This person then clicks after the word "Mitochondria"
 * in the text, where their caret was all along, and types.
 */
export const typeInAMovedCard = async (openedFirst: "the text" | "the deck") => {
  const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
  const text = mine.getText("content");
  text.insert(0, `${layout({ title: "Cells", about: "", cards: [card("a", "What makes energy?", "Mitochondria"), card("b", "What holds the DNA?", "The nucleus")] })}\n`);
  Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
  const early = openedFirst === "the text" ? bind(text) : undefined;
  const deck = new JsonDocument<Deck>(text, DECK);
  const pane = early ?? bind(text);
  pane.select(text.toString().indexOf("Mitochondria") + "Mitochondria".length);
  const classmate = new JsonDocument<Deck>(theirs.getText("content"), DECK);

  classmate.type(["cards", 1, "back"], "The nucleus, in eukaryotes");
  deck.move(["cards"], 1, 0);
  Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(mine)), "remote");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const caretAfter = /\w*$/.exec(pane.show().split("|")[0])![0];
  pane.select(pane.model.getValue().indexOf("Mitochondria") + "Mitochondria".length);
  pane.type(" (ATP)");
  const [screen, file] = [pane.model.getValue(), text.toString()];
  const cards = deck.current.cards.map(({ id, back }) => `${id}: ${back}`);
  for (const one of [deck, classmate]) one.destroy();
  return { cards, isInStep: screen === file, caretAfter };
};

/** Something watches the text and, once, writes a line at the top of it as this person types. */
export const answerTyping = () => {
  const text = new Y.Doc().getText("content");
  const pane = bind(text);
  text.observe(() => {
    if (!text.toString().startsWith("# seen")) text.insert(0, "# seen\n");
  });
  pane.type("a");
  pane.select(pane.model.getValueLength());
  pane.type("b");
  return { screen: pane.model.getValue(), file: text.toString() };
};

/**
 * A text whose lines end as Windows ends them, and once as an old Mac did,
 * seen in an editor that has its caret after "three": filled so before it was
 * bound, or made so by somebody else after. What it shows, and what it has
 * written into the text by then. Then what the file and the screen say once a
 * "!" is typed there, once a classmate takes a line out above, and once this
 * person presses Ctrl+Z.
 */
export const typeAmongOtherLineEnds = (when: "before it is bound" | "while it is open") => {
  const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
  const [text, classmates] = [mine.getText("content"), theirs.getText("content")];
  const from = (one: Y.Doc, other: Y.Doc) => Y.applyUpdate(other, Y.encodeStateAsUpdate(one, Y.encodeStateVector(other)), "remote");
  const arrive = () => {
    classmates.delete(0, classmates.length);
    classmates.insert(0, "zero\r\none\r\ntwo\rthree\r\nfour\r\n");
    from(theirs, mine);
  };
  if (when === "before it is bound") arrive();
  else text.insert(0, "one\nthree");
  from(mine, theirs);
  let writes = 0;
  text.observe((_event, transaction) => void (writes += transaction.local ? 1 : 0));
  const pane = bind(text);
  const history = new SharedUndo(text, pane.binding);
  if (when === "while it is open") arrive();
  const caretToThree = () => pane.select(pane.model.getValue().indexOf("three") + "three".length);
  caretToThree();
  classmates.insert(0, "# ");
  from(theirs, mine);
  const look = () => ({ screen: pane.show(), isInStep: pane.model.getValue() === text.toString() });
  const seen = { screen: pane.show(), writes };
  pane.type("!");
  const typed = look();
  from(mine, theirs);
  classmates.delete(classmates.toString().indexOf("two"), "two\n".length);
  from(theirs, mine);
  const thinned = look();
  history.undo();
  return { seen, typed, thinned, undone: look() };
};

/** An editor told to end its lines as Windows does: what it does, and how often it writes into the text. */
export const changeLineEnds = () => {
  const text = new Y.Doc().getText("content");
  text.insert(0, "one\ntwo\n");
  const pane = bind(text);
  let writes = 0;
  text.observe(() => void (writes += 1));
  pane.model.setEOL(1);
  return { screen: pane.model.getValue(), file: text.toString(), writes };
};

/** Three carets, one after each "=", and a classmate who writes a line above: what follows each caret then. */
export const hearWithManyCarets = () => {
  const text = new Y.Doc().getText("content");
  text.insert(0, "a=1\nb=2\nc=3\n");
  const pane = bind(text);
  pane.select(2);
  pane.addCaret(6);
  pane.addCaret(10);
  text.insert(0, "# seen\n");
  return pane.places().map(([, caret]) => pane.model.getValue()[caret!]);
};

/** A text that begins with a byte order mark, which Monaco leaves out of a model, and an "s" typed after "total". */
export const typeAfterAMark = () => {
  const text = new Y.Doc().getText("content");
  text.insert(0, "\ufefftotal = 1\n");
  const pane = bind(text, "");
  pane.select(pane.model.getValue().indexOf("total") + "total".length);
  pane.type("s");
  return { file: text.toString(), isInStep: pane.model.getValue() === text.toString() };
};
