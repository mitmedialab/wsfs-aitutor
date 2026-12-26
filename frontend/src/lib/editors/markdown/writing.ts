/**
 * What the text editor does for somebody writing Markdown: Enter goes on with
 * a list, and Ctrl/Cmd+B and Ctrl/Cmd+I put the marks for bold and italic
 * around what is selected, or take them off.
 *
 * EACH IS A COMMAND OF THE EDITOR'S, as Tab and Backspace are. That is what
 * makes it this person's typing: stored, sent and undone like the rest. An
 * edit made with `executeEdits` is taken for a program's, and is not stored
 * (`UserEdits` in `workspace/edits.ts`).
 */
import type { editor, Position, Selection } from "monaco-editor";

type TextEditor = editor.IStandaloneCodeEditor;

/** An item of a list: where it is indented to, its mark, the space after it, and its box if it has one. */
const ITEM = /^((?:\s*>)*\s*)([-*+]|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/;

/**
 * What Enter puts after `line`, with the caret at `column` (from 1): the mark
 * of the next item; `null` when the item is empty, to end the list instead;
 * undefined where Enter is only Enter.
 */
export const nextItem = (line: string, column: number): string | null | undefined => {
  const item = ITEM.exec(line);
  if (!item || column - 1 < item[0].length) return undefined;
  if (line.trimEnd().length <= item[0].trimEnd().length) return null;
  const [, indent = "", mark, number, stop, space, box] = item;
  return `${indent}${number === undefined ? mark : `${Number(number) + 1}${stop}`}${space}${box ? "[ ] " : ""}`;
};

/**
 * `text` with `mark` around what is between `from` and `to`, or without it if
 * it is there; and where that is afterwards.
 */
export const toggleMark = (text: string, from: number, to: number, mark: string) => {
  const isAround = (start: number, end: number) => {
    const [before, after] = [text.slice(0, start), text.slice(end)];
    if (!before.endsWith(mark) || !after.startsWith(mark)) return false;
    // `*` beside `**bold**` is half of its mark, unless there are three.
    if (mark !== "*") return true;
    const [opening, closing] = [/\**$/.exec(before)![0].length, /^\**/.exec(after)![0].length];
    return opening % 2 === 1 && closing % 2 === 1;
  };
  const size = mark.length;
  if (isAround(from, to))
    return { from: from - size, to: to + size, text: text.slice(from, to), selected: [from - size, to - size] as const };
  return { from, to, text: `${mark}${text.slice(from, to)}${mark}`, selected: [from + size, to + size] as const };
};

type Change = ReturnType<typeof toggleMark>;

/** `change` made, as one command: `from` to `to` replaced by `text`, and what is then `selected`. */
const make = (editor: TextEditor, selection: Selection, { from, to, text, selected }: Change) =>
  editor.executeCommand("markdown", {
    getEditOperations: (model, builder) => {
      const [start, end] = [model.getPositionAt(from), model.getPositionAt(to)];
      builder.addEditOperation(
        { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
        text,
      );
    },
    computeCursorState: (model) => {
      const [start, end] = selected.map((offset) => model.getPositionAt(offset)) as [Position, Position];
      return selection.setEndPosition(end.lineNumber, end.column).setStartPosition(start.lineNumber, start.column);
    },
  });

/** `**`, `*`, or nothing, for the key pressed with Ctrl, or Cmd on a Mac. */
const markOf = ({ key, ctrlKey, metaKey, shiftKey, altKey }: KeyboardEvent) =>
  (ctrlKey || metaKey) && !shiftKey && !altKey ? { b: "**", i: "*" }[key.toLowerCase()] : undefined;

const isPlainEnter = ({ key, ctrlKey, metaKey, shiftKey, altKey, isComposing }: KeyboardEvent) =>
  key === "Enter" && !ctrlKey && !metaKey && !shiftKey && !altKey && !isComposing;

/** The change a key makes, or undefined where it does what it does everywhere. */
const changeFor = (key: KeyboardEvent, model: editor.ITextModel, selection: Selection): Change | undefined => {
  const [from, to] = [selection.getStartPosition(), selection.getEndPosition()].map((at) => model.getOffsetAt(at)) as [number, number];
  const mark = markOf(key);
  if (mark) return toggleMark(model.getValue(), from, to, mark);
  if (!isPlainEnter(key) || from !== to) return undefined;
  const { lineNumber, column } = selection.getStartPosition();
  const next = nextItem(model.getLineContent(lineNumber), column);
  if (next === undefined) return undefined;
  if (next !== null) return { from, to, text: `\n${next}`, selected: [from + 1 + next.length, from + 1 + next.length] };
  const start = model.getOffsetAt({ lineNumber, column: 1 });
  return { from: start, to: start + model.getLineLength(lineNumber), text: "", selected: [start, start] };
};

/** Teach `editor`, which is on a Markdown file, all of the above. */
export const helpWriting = (editor: TextEditor) => {
  /**
   * Prose is wrapped. And Enter is a new line even while words are being
   * suggested, as they are while anybody writes any: Tab takes one.
   */
  editor.updateOptions({ wordWrap: "on", acceptSuggestionOnEnter: "off" });
  return editor.onKeyDown((event) => {
    const [model, selections] = [editor.getModel(), editor.getSelections() ?? []];
    if (!model || selections.length !== 1 || editor.getRawOptions().readOnly) return;
    const change = changeFor(event.browserEvent, model, selections[0]!);
    if (!change) return;
    event.preventDefault();
    event.stopPropagation();
    make(editor, selections[0]!, change);
    editor.revealPosition(editor.getPosition()!);
  });
};

// ── tests ────────────────────────────────────────────────────────────────────
// What needs an editor -- that it is stored, sent and undone -- is checked in
// a browser: `e2e/browser/markdown.mjs`.
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { marked } from "./writing.harness";

declare namespace nextItem {
  export type AfterEnter = Table<
    typeof nextItem,
    [
      [args: [line: "- one", column: 6], expected: "- "],
      [args: [line: "  * two", column: 8], expected: "  * "],
      [args: [line: "9. nine", column: 8], expected: "10. "],
      [args: [line: "2) two", column: 7], expected: "3) "],
      /** the next box is empty, whatever this one is */
      [args: [line: "- [x] done", column: 11], expected: "- [ ] "],
      [args: [line: "> - quoted", column: 11], expected: "> - "],
      /** in the middle, the rest goes with the new item */
      [args: [line: "- one two", column: 6], expected: "- "],
      /** nothing in it: the list ends */
      [args: [line: "- ", column: 3], expected: null],
      [args: [line: "  - [ ] ", column: 9], expected: null],
      /** before the mark, or no list at all */
      [args: [line: "- one", column: 1], expected: undefined],
      [args: [line: "-one", column: 5], expected: undefined],
      [args: [line: "**bold** words", column: 15], expected: undefined],
      [args: [line: "1.5 is a number", column: 16], expected: undefined],
      [args: [line: "", column: 1], expected: undefined],
    ]
  >;
}

declare namespace toggleMark {
  /** The text with `[` and `]` where the selection is, before and after. */
  export type Marks = Table<
    typeof marked,
    [
      [args: [text: "a [word] here", mark: "**"], expected: "a **[word]** here"],
      [args: [text: "a **[word]** here", mark: "**"], expected: "a [word] here"],
      [args: [text: "a [word] here", mark: "*"], expected: "a *[word]* here"],
      [args: [text: "a *[word]* here", mark: "*"], expected: "a [word] here"],
      /** italic put on bold, and taken off both */
      [args: [text: "a **[word]** here", mark: "*"], expected: "a ***[word]*** here"],
      [args: [text: "a ***[word]*** here", mark: "*"], expected: "a **[word]** here"],
      /** with nothing selected, the marks to type between */
      [args: [text: "a [] here", mark: "**"], expected: "a **[]** here"],
    ]
  >;
}
