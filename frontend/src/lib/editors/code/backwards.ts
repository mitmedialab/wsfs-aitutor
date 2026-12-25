/**
 * Typing over what was selected from right to left, in Safari and Firefox.
 *
 * There Monaco takes typing through a hidden text box holding the lines
 * around the caret (Chrome has it from the browser's `EditContext` instead).
 * For a selection made backwards, by dragging to the left or with
 * Shift+Left, Monaco 20.2.1 gives that box a range that ends before it
 * starts, which a browser makes into no range at all: the next letter typed
 * went in beside what was selected, was not recognized as typing over it, and
 * was lost. The box has no use for the direction, so it is given the range
 * forwards.
 *
 * To be taken out when Monaco orders the range itself: the test below, asked
 * without `fixBackwardSelections`, says whether it does.
 */
import { TextAreaState } from "@codingame/monaco-vscode-api/vscode/vs/editor/browser/controller/editContext/textArea/textAreaEditContextState";

const original = TextAreaState.fromScreenReaderContentState;

/** What the text box holds, its selection starting where it starts. */
const forwards: typeof original = (state) =>
  original.call(TextAreaState, {
    ...state,
    selectionStart: Math.min(state.selectionStart, state.selectionEnd),
    selectionEnd: Math.max(state.selectionStart, state.selectionEnd),
  });

/** For every editor on the page. Before the first is made, or after. */
export const fixBackwardSelections = () => {
  TextAreaState.fromScreenReaderContentState = forwards;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { typeOver } from "./backwards.harness";

declare namespace fixBackwardSelections {
  /** "b" of "abc" selected, either way, and "x" typed: the editor is told to type an "x", over the selection. */
  export type Forwards = Expect<Invoke<typeof typeOver, ["forwards"]>, "=", { text: "x"; replacePrevCharCnt: 0; box: "axc" }>;
  export type Backwards = Expect<Invoke<typeof typeOver, ["backwards"]>, "=", { text: "x"; replacePrevCharCnt: 0; box: "axc" }>;
}
