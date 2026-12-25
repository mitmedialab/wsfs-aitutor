/**
 * What `backwards.ts`'s tests call: Monaco's own reading of its hidden text
 * box, over a text box as a browser has one, "abc" in it and "b" selected.
 * Imported by `backwards.ts` as a type only.
 */
import { Selection } from "@codingame/monaco-vscode-api/vscode/vs/editor/common/core/selection";
import {
  TextAreaState,
  type ITextAreaWrapper,
} from "@codingame/monaco-vscode-api/vscode/vs/editor/browser/controller/editContext/textArea/textAreaEditContextState";

import { fixBackwardSelections } from "./backwards";

export const typeOver = (way: "forwards" | "backwards") => {
  fixBackwardSelections();
  const box = document.createElement("textarea");
  const wrapper: ITextAreaWrapper = {
    getValue: () => box.value,
    setValue: (_, value) => void (box.value = value),
    getSelectionStart: () => box.selectionStart,
    getSelectionEnd: () => box.selectionEnd,
    setSelectionRange: (_, start, end) => box.setSelectionRange(start, end),
  };
  const [selectionStart, selectionEnd] = way === "forwards" ? [1, 2] : [2, 1];
  const shown = TextAreaState.fromScreenReaderContentState({
    value: "abc",
    selection: way === "forwards" ? new Selection(1, 2, 1, 3) : new Selection(1, 3, 1, 2),
    selectionStart,
    selectionEnd,
    startPositionWithinEditor: new Selection(1, 1, 1, 1).getStartPosition(),
    newlineCountBeforeSelection: 0,
  });
  shown.writeToTextArea("test", wrapper, true);
  box.setRangeText("x", box.selectionStart, box.selectionEnd, "end");
  const { text, replacePrevCharCnt } = TextAreaState.deduceInput(shown, TextAreaState.readFromTextArea(wrapper, shown), false);
  return { text, replacePrevCharCnt, box: box.value };
};
