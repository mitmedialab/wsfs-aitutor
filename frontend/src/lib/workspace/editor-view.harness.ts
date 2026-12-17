/**
 * What `editor-view.ts`'s tests call: an editor that answers as Monaco would.
 * Imported by `editor-view.ts` as a type only.
 */
import { editorView } from "./editor-view";

/** What `editorView` says of a file of `lines` lines, with these in view, the cursor there, and this selected. */
export const viewOf = (
  lines: number,
  inView: [number, number] | null,
  cursor: number | null,
  selected: [number, number, number, number] | null,
) =>
  editorView({
    getVisibleRanges: () => (inView ? [{ startLineNumber: inView[0], endLineNumber: inView[1] }] : []),
    getPosition: () => (cursor === null ? null : { lineNumber: cursor }),
    getSelection: () =>
      selected
        ? {
            startLineNumber: selected[0],
            startColumn: selected[1],
            endLineNumber: selected[2],
            endColumn: selected[3],
          }
        : null,
    getModel: () => (lines ? { getLineCount: () => lines } : null),
  });
