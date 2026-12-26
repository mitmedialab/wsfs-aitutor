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

/** `words` in place of what is between two offsets. */
type Edit = { from: number; to: number; words: string };

/**
 * What a key does: the edits, up the file or down it, and what is selected
 * after. ONLY WHAT DIFFERS IS EDITED. Somebody else's caret, and what they are
 * just typing, is at a character of the text: a paragraph taken out and put
 * back with `**` around it is another paragraph to them.
 */
type Change = { edits: Edit[]; selected: readonly [from: number, to: number] };

/**
 * What Tab does to `line`, an item with nothing in it yet: it goes under the
 * item above, as far in as that one's words, and is the first there if it has
 * a number. Offsets are from the start of the line. Undefined for any other.
 */
export const nestItem = (line: string): Change | undefined => {
  const item = itemOf(line);
  if (item?.[0] !== line) return undefined;
  const [, { length: from } = "", mark = "", number, , space = ""] = item;
  const deeper = { from, to: from, words: " ".repeat(mark.length + space.length) };
  const first = number === undefined ? [] : [{ from, to: from + number.length, words: "1" }];
  const end = line.length + deeper.words.length + 1 - (number?.length ?? 1);
  return { edits: [deeper, ...first], selected: [end, end] };
};

/** How many `*` there are at `at`, before it and after, between `low` and `high`. */
const starsAt = (text: string, at: number, low = 0, high = text.length) => {
  let [start, end] = [at, at];
  while (start > low && text[start - 1] === "*") start -= 1;
  while (end < high && text[end] === "*") end += 1;
  return end - start;
};

/** How often `mark` is in so many `*` in a row: two are bold, and one left over is italic. */
const marksIn = (stars: number, mark: string) => (mark === "*" ? stars % 2 : Math.floor(stars / 2));

/** Whether a `mark` that began before `at` is still open there. In code, escaped, or with space on both sides, `*` is only itself. */
const isOpenAt = (text: string, at: number, mark: string) => {
  const paragraph = text.slice(0, at).split(/\n[ \t\r]*\n/).at(-1)!;
  const runs = paragraph.replace(/\\[^]|`[^`]*`/g, "x").match(/(?<=[^\s*])\*+|\*+(?=[^\s*])/g) ?? [];
  return runs.reduce((count, run) => count + marksIn(run.length, mark), 0) % 2 === 1;
};

/** What is selected, without the space at its ends: `**two **` marks nothing. */
const withoutSpace = (text: string, from: number, to: number) => {
  const words = text.slice(from, to);
  return [to - words.trimStart().length, from + words.trimEnd().length] as const;
};

/**
 * `mark` put around what is selected in `text`, or taken off if it is there,
 * just outside or just inside. With nothing selected, two marks to type
 * between; at the end of what has them, on past the one that closes it; and
 * just after that, back before it, to go on.
 */
export const toggleMark = (text: string, first: number, last: number, mark: string): Change => {
  const size = mark.length;
  const [from, to] = first < last ? withoutSpace(text, first, last) : [first, last];
  if (from > to) return { edits: [], selected: [first, last] };
  const isAround = (start: number, end: number) =>
    start >= size &&
    text.startsWith(mark, start - size) &&
    text.startsWith(mark, end) &&
    // One of the two of `**bold**` is no `*`, unless there are three. With nothing selected, each side is counted by itself.
    (mark !== "*" || (marksIn(starsAt(text, start, 0, end), mark) === 1 && marksIn(starsAt(text, end, start), mark) === 1));
  const takeOff = (start: number, end: number): Change => ({
    edits: [
      { from: start - size, to: start, words: "" },
      { from: end, to: end + size, words: "" },
    ],
    selected: [start - size, end - size],
  });
  if (isAround(from, to)) return takeOff(from, to);
  if (to - from > 2 * size && isAround(from + size, to - size)) return takeOff(from + size, to - size);
  if (from === to) {
    const space = /[ \t]*$/.exec(text.slice(0, to))![0];
    if (marksIn(starsAt(text, to, to), mark) > 0 && isOpenAt(text, to - space.length, mark)) {
      const past = [to + size, to + size] as const;
      if (space === "") return { edits: [], selected: past };
      // Nothing ends with a space before its mark, so that comes after it.
      return { edits: [{ from: to - space.length, to, words: "" }, { from: to + size, to: to + size, words: space }], selected: past };
    }
    const isJustAfter = text.startsWith(mark, to - size) && marksIn(starsAt(text, to, 0, to), mark) > 0 && isOpenAt(text, to - size, mark);
    if (isJustAfter) return { edits: [], selected: [to - size, to - size] };
  }
  return { edits: [from, to].map((at) => ({ from: at, to: at, words: mark })), selected: [from + size, to + size] };
};

/** `change` made, as one command, unless it is only of what is selected. */
const make = (editor: TextEditor, selection: Selection, { edits, selected }: Change) => {
  const after = (model: editor.ITextModel) => {
    const [start, end] = selected.map((offset) => model.getPositionAt(offset)) as [Position, Position];
    // From the top: an end put before the start would become the start. The direction stays.
    return selection.setStartPosition(1, 1).setEndPosition(end.lineNumber, end.column).setStartPosition(start.lineNumber, start.column);
  };
  // Monaco passes over a command without edits, and what it selects.
  if (edits.length === 0) return editor.setSelection(after(editor.getModel()!));
  editor.executeCommand("markdown", {
    getEditOperations: (model, builder) => {
      for (const { from, to, words } of edits) {
        const [start, end] = [model.getPositionAt(from), model.getPositionAt(to)];
        builder.addEditOperation(
          { startLineNumber: start.lineNumber, startColumn: start.column, endLineNumber: end.lineNumber, endColumn: end.column },
          words,
        );
      }
    },
    computeCursorState: after,
  });
};

/** `**`, `*`, or nothing, for the key pressed with Ctrl, or Cmd on a Mac. */
const markOf = (event: KeyboardEvent) =>
  isCommand(event) && !event.shiftKey ? { b: "**", i: "*" }[event.key.toLowerCase()] : undefined;

const isPlain = ({ ctrlKey, metaKey, shiftKey, altKey, isComposing }: KeyboardEvent) =>
  !ctrlKey && !metaKey && !shiftKey && !altKey && !isComposing;

/** `change`, of a line, for the text that has the line at `start`. */
const moved = ({ edits, selected: [from, to] }: Change, start: number): Change => ({
  edits: edits.map((edit) => ({ ...edit, from: edit.from + start, to: edit.to + start })),
  selected: [from + start, to + start],
});

/** The change a key makes, or undefined where it does what it does everywhere. */
const changeFor = (key: KeyboardEvent, model: editor.ITextModel, selection: Selection): Change | undefined => {
  const [from, to] = [selection.getStartPosition(), selection.getEndPosition()].map((at) => model.getOffsetAt(at)) as [number, number];
  const mark = markOf(key);
  if (mark) return toggleMark(model.getValue(), from, to, mark);
  if (!["Enter", "Tab"].includes(key.key) || !isPlain(key) || from !== to) return undefined;
  const { lineNumber, column } = selection.getStartPosition();
  const line = model.getLineContent(lineNumber);
  const start = from - column + 1;
  const isListed = () => !isInCode(model.getLinesContent().slice(0, lineNumber - 1));
  if (key.key === "Tab") {
    const nested = column > line.length ? nestItem(line) : undefined;
    return nested && isListed() ? moved(nested, start) : undefined;
  }
  const next = nextItem(line, column);
  if (next === undefined || !isListed()) return undefined;
  if (next === null) return { edits: [{ from: start, to: start + line.length, words: "" }], selected: [start, start] };
  const end = from + 1 + next.length;
  return { edits: [{ from, to, words: `\n${next}` }], selected: [end, end] };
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
import type { marked, nested, writeAlone, writeTogether } from "./writing.harness";

declare namespace helpWriting {
  /** Keys pressed and words typed, and what is there and selected then, from `[` to the caret at `]`. */
  export type Alone = Table<
    typeof writeAlone,
    [
      /** twice, and all is as it was */
      [args: [text: "say [] here now", keys: ["Ctrl+B"]], expected: "say **[]** here now"],
      [args: [text: "say [] here now", keys: ["Ctrl+B", "Ctrl+B"]], expected: "say [] here now"],
      [args: [text: "say [] here now", keys: ["Ctrl+I", "Ctrl+I"]], expected: "say [] here now"],
      [args: [text: "a w[]ord here", keys: ["Ctrl+B", "Ctrl+B", "x"]], expected: "a wx[]ord here"],
      [args: [text: "a [w] b", keys: ["Ctrl+B", "Ctrl+B"]], expected: "a [w] b"],
      [args: [text: "a word[]\nnext", keys: ["Ctrl+I", "Ctrl+I"]], expected: "a word[]\nnext"],
      [args: [text: "**one**[]", keys: ["Ctrl+B", "Ctrl+B"]], expected: "**one**[]"],
      [args: [text: "**one[]**", keys: ["Ctrl+B", "Ctrl+B"]], expected: "**one[]**"],
      [args: [text: "*one*[]", keys: ["Ctrl+I", "Ctrl+I"]], expected: "*one*[]"],
      [args: [text: "***one***[]", keys: ["Ctrl+B", "Ctrl+B"]], expected: "***one***[]"],
      [args: [text: "**a[]b**", keys: ["Ctrl+I", "Ctrl+I"]], expected: "**a[]b**"],
      /** selected from its end to its start, and still so */
      [args: [text: "a ]word[ here", keys: ["Ctrl+B"]], expected: "a **]word[** here"],
      [args: [text: "a ]word[ here", keys: ["Ctrl+B", "Ctrl+B"]], expected: "a ]word[ here"],
      /** on, words, off, and more words */
      [args: [text: "say []", keys: ["Ctrl+B", "hello", "Ctrl+B", " next"]], expected: "say **hello** next[]"],
      [args: [text: "* say []", keys: ["Ctrl+I", "hello", "Ctrl+I", " next"]], expected: "* say *hello* next[]"],
      [args: [text: "[]", keys: ["Ctrl+B", "Ctrl+I", "both", "Ctrl+I", " bold", "Ctrl+B", "."]], expected: "***both* bold**.[]"],
      [args: [text: "`*` or \\* or 2 * 3, *so[]*", keys: ["Ctrl+I"]], expected: "`*` or \\* or 2 * 3, *so*[]"],
      /** on again right after it: more of the same */
      [args: [text: "**one**[]", keys: ["Ctrl+B", " two", "Ctrl+B", "."]], expected: "**one two**.[]"],
      /** a space typed before it ends comes after the mark, since nothing ends with one */
      [args: [text: "say []", keys: ["Ctrl+B", "hello ", "Ctrl+B", "next"]], expected: "say **hello** next[]"],
      [args: [text: "say []", keys: ["Ctrl+I", "hello  ", "Ctrl+I", "next"]], expected: "say *hello*  next[]"],
      /** a mark that opens something isn't passed, nor one of another kind */
      [args: [text: "**one** and[]**two**", keys: ["Ctrl+B"]], expected: "**one** and**[]****two**"],
      [args: [text: "*one\n\ntwo[]*", keys: ["Ctrl+I"]], expected: "*one\n\ntwo*[]**"],
      [args: [text: "**one[]**", keys: ["Ctrl+I"]], expected: "**one*[]***"],
      /** the space at the ends of what is selected stays outside */
      [args: [text: "[A line.\n]Next", keys: ["Ctrl+B"]], expected: "**[A line.]**\nNext"],
      [args: [text: "one [two ]three", keys: ["Ctrl+B"]], expected: "one **[two]** three"],
      [args: [text: "[ word]", keys: ["Ctrl+I"]], expected: " *[word]*"],
      [args: [text: "[**two** ]three", keys: ["Ctrl+B"]], expected: "[two] three"],
      [args: [text: "one]  [two", keys: ["Ctrl+B"]], expected: "one]  [two"],
    ]
  >;

  /**
   * Ada presses a key in a text that Ben has open too. He types "TP" where his
   * caret is, `^`, once her edit has reached him, or before that. What they
   * both have then, and once she has taken hers back.
   */
  export type Together = Table<
    typeof writeTogether,
    [
      [args: [text: "[The cell makes energy^ here.]", key: "b"], expected: ["**The cell makes energyTP here.**", "The cell makes energyTP here."]],
      [args: [text: "[The cell makes energy^ here.]", key: "b", isAtOnce: true], expected: ["**The cell makes energyTP here.**", "The cell makes energyTP here."]],
      [args: [text: "**[The cell^ here.]**", key: "b"], expected: ["The cellTP here.", "**The cellTP here.**"]],
      [args: [text: "[**The cell^ here.**]", key: "b", isAtOnce: true], expected: ["The cellTP here.", "**The cellTP here.**"]],
      [args: [text: "a [wo^rd] here", key: "i"], expected: ["a *woTPrd* here", "a woTPrd here"]],
      [args: [text: "- one\n- []^", key: "Tab"], expected: ["- one\n  - TP", "- one\n- TP"]],
      [args: [text: "1. one\n2. []^", key: "Tab", isAtOnce: true], expected: ["1. one\n   1. TP", "1. one\n2. TP"]],
      [args: [text: "- one[]\n^", key: "Enter"], expected: ["- one\n- \nTP", "- one\nTP"]],
      [args: [text: "- one\n- []\n^", key: "Enter"], expected: ["- one\n\nTP", "- one\n- \nTP"]],
    ]
  >;
}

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

declare namespace nestItem {
  /** `|` is the caret. */
  export type AfterTab = Table<
    typeof nested,
    [
      [args: [line: "- "], expected: "  - |"],
      [args: [line: "> * [ ] "], expected: ">   * [ ] |"],
      /** a list under another begins at 1, or it isn't one */
      [args: [line: "  3. "], expected: "     1. |"],
      [args: [line: "12) "], expected: "    1) |"],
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
