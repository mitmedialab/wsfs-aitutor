/**
 * What the text editor does for somebody writing Markdown: Enter goes on with
 * a list, Tab puts an item with nothing in it yet under the one above, and
 * Ctrl+B and Ctrl+I (Cmd on a Mac) put the marks for bold and italic around
 * what is selected, or take them off.
 *
 * EACH IS A COMMAND OF THE EDITOR'S, as Tab and Backspace are. That is what
 * makes it this person's typing: stored, sent and undone like the rest. An
 * edit made with `executeEdits` is taken for a program's, and is not stored
 * (`UserEdits` in `workspace/edits.ts`).
 */
import type { editor, Position, Selection } from "monaco-editor";
import { isCommand } from "../../command-key";
import { lineAtTop, scrollToLine } from "./together";

type TextEditor = editor.IStandaloneCodeEditor;

/** An item of a list: where it is indented to, its mark, the space after it, and its box if it has one. */
const ITEM = /^((?:\s*>)*\s*)([-*+]|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/;

/** `* * *` is a line across the page, not a list in a list. */
const RULE = /^[\s>]*([-*_])(?:\s*\1){2,}\s*$/;

/** The item that begins `line`, up to its words. */
const itemOf = (line: string) => (RULE.test(line) ? null : ITEM.exec(line));

/** Whether what follows `lines` is in a block of code, where nothing is a list: the last fence that opened hasn't closed. */
export const isInCode = (lines: readonly string[]): boolean => {
  let fence = "";
  for (const line of lines) {
    const [, marks = "", info = ""] = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence === "") fence = marks.startsWith("`") && info.includes("`") ? "" : marks;
    else if (marks.startsWith(fence) && info.trim() === "") fence = "";
  }
  return fence !== "";
};

/**
 * What Enter puts after `line`, with the caret at `column` (from 1): the mark
 * of the next item; `null` when the item is empty, to end the list instead;
 * undefined where Enter is only Enter.
 */
export const nextItem = (line: string, column: number): string | null | undefined => {
  const item = itemOf(line);
  if (!item || column - 1 < item[0].length) return undefined;
  if (line.trimEnd().length <= item[0].trimEnd().length) return null;
  const [, indent = "", mark, number, stop, space, box] = item;
  return `${indent}${number === undefined ? mark : `${Number(number) + 1}${stop}`}${space}${box ? "[ ] " : ""}`;
};

/**
 * `line`, an item with nothing in it yet, as Tab leaves it: under the item
 * above, as far in as that one's words, and the first there if it has a
 * number. Undefined for any other line.
 */
export const nestedItem = (line: string): string | undefined => {
  const item = itemOf(line);
  if (item?.[0] !== line) return undefined;
  const [, indent = "", mark = "", number, stop, space = "", box = ""] = item;
  return `${indent}${" ".repeat(mark.length + space.length)}${number === undefined ? mark : `1${stop}`}${space}${box}`;
};

/**
 * `text` with `mark` around what is between `from` and `to`, or without it if
 * it is there, just outside or just inside; and where that is afterwards.
 */
export const toggleMark = (text: string, from: number, to: number, mark: string) => {
  /** How many `*` there are at `at`, before it and after. */
  const stars = (at: number) => /\**$/.exec(text.slice(0, at))![0].length + /^\**/.exec(text.slice(at))![0].length;
  const isAround = (start: number, end: number) =>
    text.slice(0, start).endsWith(mark) &&
    text.startsWith(mark, end) &&
    // One of the two of `**bold**` is no `*`, unless there are three.
    (mark !== "*" || (stars(start) % 2 === 1 && stars(end) % 2 === 1));
  const size = mark.length;
  if (isAround(from, to))
    return { from: from - size, to: to + size, text: text.slice(from, to), selected: [from - size, to - size] as const };
  if (to - from > 2 * size && isAround(from + size, to - size))
    return { from, to, text: text.slice(from + size, to - size), selected: [from, to - 2 * size] as const };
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
const markOf = (event: KeyboardEvent) =>
  isCommand(event) && !event.shiftKey ? { b: "**", i: "*" }[event.key.toLowerCase()] : undefined;

const isPlain = ({ ctrlKey, metaKey, shiftKey, altKey, isComposing }: KeyboardEvent) =>
  !ctrlKey && !metaKey && !shiftKey && !altKey && !isComposing;

/** `toggleMark` for what is selected; or, with the caret inside a word that has the marks, for the word. */
const markedAt = (model: editor.ITextModel, selection: Selection, [from, to]: readonly [number, number], mark: string): Change => {
  const text = model.getValue();
  const word = selection.isEmpty() ? model.getWordAtPosition(selection.getStartPosition()) : null;
  if (word && word.startColumn < selection.startColumn && selection.startColumn < word.endColumn) {
    const start = from - selection.startColumn + word.startColumn;
    const bare = toggleMark(text, start, start + word.word.length, mark);
    if (bare.text === word.word) return { ...bare, selected: [from - mark.length, from - mark.length] };
  }
  return toggleMark(text, from, to, mark);
};

/** The change a key makes, or undefined where it does what it does everywhere. */
const changeFor = (key: KeyboardEvent, model: editor.ITextModel, selection: Selection): Change | undefined => {
  const [from, to] = [selection.getStartPosition(), selection.getEndPosition()].map((at) => model.getOffsetAt(at)) as [number, number];
  const mark = markOf(key);
  if (mark) return markedAt(model, selection, [from, to], mark);
  if (!["Enter", "Tab"].includes(key.key) || !isPlain(key) || from !== to) return undefined;
  const { lineNumber, column } = selection.getStartPosition();
  const line = model.getLineContent(lineNumber);
  const next = key.key === "Enter" ? nextItem(line, column) : column > line.length ? nestedItem(line) : undefined;
  if (next === undefined || isInCode(model.getLinesContent().slice(0, lineNumber - 1))) return undefined;
  if (next !== null && key.key === "Enter") return { from, to, text: `\n${next}`, selected: [from + 1 + next.length, from + 1 + next.length] };
  const [start, whole] = [from - column + 1, next ?? ""];
  return { from: start, to: start + line.length, text: whole, selected: [start + whole.length, start + whole.length] };
};

/**
 * WRAPPED TEXT LOSES ITS PLACE BEHIND ANOTHER TAB. The dock takes the panel
 * out of the page, Monaco wraps the text again to no width at all, a word or
 * less to a line, and coming back is at the end. So the line that was at the
 * top is put back there.
 */
const keepPlace = (editor: TextEditor) => {
  let [place, isAway] = [lineAtTop(editor), false];
  const isNowhere = () => (isAway ||= editor.getContainerDomNode().clientHeight === 0);
  const parts = [
    editor.onDidScrollChange(() => {
      if (!isNowhere()) place = lineAtTop(editor);
    }),
    editor.onDidLayoutChange(() => {
      if (!isNowhere() || editor.getContainerDomNode().clientHeight === 0) return;
      isAway = false;
      scrollToLine(editor, place);
    }),
  ];
  return { dispose: () => parts.forEach((part) => part.dispose()) };
};

/** Teach `editor`, which is on a Markdown file, all of the above, until it is on another kind of file. */
export const helpWriting = (editor: TextEditor) => {
  const { wordWrap = "off", acceptSuggestionOnEnter = "on" } = editor.getRawOptions();
  /**
   * Prose is wrapped. And Enter is a new line even while words are being
   * suggested, as they are while anybody writes any: Tab takes one.
   */
  editor.updateOptions({ wordWrap: "on", acceptSuggestionOnEnter: "off" });
  const kept = keepPlace(editor);
  const keys = editor.onKeyDown((event) => {
    const [model, selections] = [editor.getModel(), editor.getSelections() ?? []];
    if (!model || selections.length !== 1 || editor.getRawOptions().readOnly) return;
    const change = changeFor(event.browserEvent, model, selections[0]!);
    if (!change) return;
    event.preventDefault();
    event.stopPropagation();
    make(editor, selections[0]!, change);
    editor.revealPosition(editor.getPosition()!);
  });
  return {
    dispose: () => {
      kept.dispose();
      keys.dispose();
      editor.updateOptions({ wordWrap, acceptSuggestionOnEnter });
    },
  };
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
      [args: [line: "* * *", column: 6], expected: undefined],
      [args: [line: "- - -", column: 6], expected: undefined],
    ]
  >;
}

declare namespace nestedItem {
  export type AfterTab = Table<
    typeof nestedItem,
    [
      [args: [line: "- "], expected: "  - "],
      [args: [line: "> * [ ] "], expected: ">   * [ ] "],
      /** a list under another begins at 1, or it isn't one */
      [args: [line: "  3. "], expected: "     1. "],
      [args: [line: "- one"], expected: undefined],
      [args: [line: "  "], expected: undefined],
    ]
  >;
}

declare namespace isInCode {
  export type Fences = Table<
    typeof isInCode,
    [
      [args: [lines: ["```sh"]], expected: true],
      [args: [lines: ["```sh", "- a", "```"]], expected: false],
      [args: [lines: ["- one", "  ~~~~", "  ~~~", "  ```"]], expected: true],
      [args: [lines: ["1. ```", "   ````"]], expected: false],
      /** code in a line, and a fence with a name, which closes nothing */
      [args: [lines: ["```one``` line"]], expected: false],
      [args: [lines: ["```", "```sh"]], expected: true],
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
      /** the marks selected too */
      [args: [text: "a [**word**] here", mark: "**"], expected: "a [word] here"],
      [args: [text: "a [*word*] here", mark: "*"], expected: "a [word] here"],
      [args: [text: "a [**word**] here", mark: "*"], expected: "a *[**word**]* here"],
      /** with nothing selected, the marks to type between */
      [args: [text: "a [] here", mark: "**"], expected: "a **[]** here"],
    ]
  >;
}
