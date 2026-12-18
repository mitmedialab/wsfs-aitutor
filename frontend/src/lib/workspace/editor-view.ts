/**
 * What an editor shows of its file, in a few words, for the tutor: the lines
 * in view, where the cursor is, what is selected. It goes with a question
 * beside the file's name (`tutor-question.ts`), so the tutor knows where the
 * person is looking without being sent the file or a picture of it -- and
 * reads from there (`llms/tutor/screen.py`, `describe_screen`).
 *
 * Over the few calls it needs of a Monaco editor, so any editor that can
 * answer them can say the same.
 */

type Range = { startLineNumber: number; endLineNumber: number };

/** What `editorView` asks of an editor: Monaco's own methods, by these names. */
export type ViewedEditor = {
  getVisibleRanges(): Range[];
  getPosition(): { lineNumber: number } | null;
  getSelection(): (Range & { startColumn: number; endColumn: number }) | null;
  getModel(): { getLineCount(): number } | null;
};

const span = (start: number, end: number) => (start === end ? `line ${start}` : `lines ${start}-${end}`);

/** "lines 12-40 of 120 in view; cursor on line 21; lines 20-22 selected", or undefined when there is nothing to say. */
export function editorView(editor: ViewedEditor | undefined): string | undefined {
  if (!editor) return undefined;
  const parts: string[] = [];
  const total = editor.getModel()?.getLineCount();
  const ranges = editor.getVisibleRanges();
  if (ranges.length > 0) {
    const first = Math.min(...ranges.map((one) => one.startLineNumber));
    const last = Math.max(...ranges.map((one) => one.endLineNumber));
    if (!(total !== undefined && first === 1 && last >= total))
      parts.push(`${span(first, last)}${total === undefined ? "" : ` of ${total}`} in view`);
  }
  const cursor = editor.getPosition();
  if (cursor) parts.push(`cursor on line ${cursor.lineNumber}`);
  const selection = editor.getSelection();
  if (
    selection &&
    (selection.startLineNumber !== selection.endLineNumber || selection.startColumn !== selection.endColumn)
  )
    parts.push(`${span(selection.startLineNumber, selection.endLineNumber)} selected`);
  return parts.length ? parts.join("; ") : undefined;
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `editor-view.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { viewOf } from "./editor-view.harness";

declare namespace editorView {
  /**
   * The lines in view, unless the whole file is; the cursor; a selection,
   * when something is selected.
   */
  export type Description = Table<
    typeof viewOf,
    [
      [args: [lines: 120, inView: [12, 40], cursor: 21, selected: [20, 1, 22, 5]], expected: "lines 12-40 of 120 in view; cursor on line 21; lines 20-22 selected"],
      [args: [lines: 30, inView: [1, 30], cursor: 4, selected: [4, 3, 4, 3]], expected: "cursor on line 4"],
      [args: [lines: 30, inView: [1, 30], cursor: 4, selected: [4, 3, 4, 9]], expected: "cursor on line 4; line 4 selected"],
      [args: [lines: 0, inView: null, cursor: null, selected: null], expected: undefined],
    ]
  >;
}
