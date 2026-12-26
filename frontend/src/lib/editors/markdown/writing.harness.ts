/** What `writing.ts`'s tests call. Imported by `writing.ts` as a type only. */
import { Selection } from "@codingame/monaco-vscode-api/vscode/vs/editor/common/core/selection";
import * as Y from "yjs";
import { bind } from "../code/binding.harness";
import { SharedUndo } from "../code/undo";
import { helpWriting, nestItem, toggleMark } from "./writing";

type Change = ReturnType<typeof toggleMark>;

/** `text` with the edits of `change` made. */
const made = (text: string, { edits }: Change) =>
  [...edits]
    .sort((one, other) => other.from - one.from || other.to - one.to)
    .reduce((next, { from, to, words }) => next.slice(0, from) + words + next.slice(to), text);

/** `text`, in which `[` and `]` are the selection, with `mark` put on or taken off, and the selection after. */
export const marked = (text: string, mark: string) => {
  const [before = "", selection = "", after = ""] = text.split(/[[\]]/);
  const whole = before + selection + after;
  const change = toggleMark(whole, before.length, before.length + selection.length, mark);
  const next = made(whole, change);
  const [start, end] = change.selected;
  return `${next.slice(0, start)}[${next.slice(start, end)}]${next.slice(end)}`;
};

/** `line` as Tab leaves it, with the caret in it as `|`. */
export const nested = (line: string) => {
  const change = nestItem(line);
  if (!change) return undefined;
  const [next, [at]] = [made(line, change), change.selected];
  return `${next.slice(0, at)}|${next.slice(at)}`;
};

const nothing = () => ({ dispose: () => {} });

/** An editor of a Markdown file bound to `text`, its keys and its undo. What is around the binding is a stand-in for Monaco's. */
const person = (text: Y.Text) => {
  const pane = bind(text);
  const lines = () => pane.model.getValue().split("\n");
  const model = {
    ...pane.model,
    getLineContent: (line: number) => lines()[line - 1],
    getLinesContent: lines,
    getWordAtPosition: ({ lineNumber, column }: { lineNumber: number; column: number }) => {
      const words = [...lines()[lineNumber - 1]!.matchAll(/\w+/g)];
      const word = words.find(({ index, 0: found }) => index < column && column <= index + found.length + 1);
      return word ? { word: word[0], startColumn: word.index + 1, endColumn: word.index + 1 + word[0].length } : null;
    },
  };
  type Command = { getEditOperations: (of: typeof model, builder: object) => void; computeCursorState: (of: typeof model) => Selection };
  let press: (event: object) => void = () => {};
  helpWriting({
    getModel: () => model,
    getRawOptions: () => ({}),
    updateOptions: () => {},
    getScrollTop: () => 0,
    getVisibleRanges: () => [],
    getContainerDomNode: () => ({ clientHeight: 100 }),
    getTopForLineNumber: () => 0,
    getBottomForLineNumber: () => 0,
    onDidScrollChange: nothing,
    onDidLayoutChange: nothing,
    onKeyDown: (listener: typeof press) => {
      press = listener;
      return nothing();
    },
    getSelections: () =>
      pane.editor
        .getSelections()
        .map((one) => new Selection(one.selectionStartLineNumber, one.selectionStartColumn, one.positionLineNumber, one.positionColumn)),
    getPosition: () => ({ lineNumber: 1, column: 1 }),
    revealPosition: () => {},
    executeCommand: (_source: string, command: Command) => {
      const edits: { range: unknown; text: string }[] = [];
      command.getEditOperations(model, { addEditOperation: (range: unknown, words: string) => edits.push({ range, text: words }) });
      model.applyEdits(edits);
      const after = command.computeCursorState(model);
      pane.select(model.getOffsetAt(after.getStartPosition()), model.getOffsetAt(after.getEndPosition()));
    },
  } as never);
  const history = new SharedUndo(text, pane.binding);
  const pressed = (key: string) => ({
    browserEvent: { key, ctrlKey: key.length === 1, metaKey: false, shiftKey: false, altKey: false, isComposing: false },
    preventDefault: () => {},
    stopPropagation: () => {},
  });
  return { ...pane, history, press: (key: string) => press(pressed(key)) };
};

/**
 * Two people with `text` open: Ada, with what is between `[` and `]`
 * selected, and Ben, with his caret at `^`. Ada presses `key` (with Ctrl, if
 * it is a letter) and Ben types "TP", before her edit reaches him if
 * `isAtOnce`. What both have then, and once Ada has pressed Ctrl+Z.
 */
export const writeTogether = (text: string, key: string, isAtOnce = false) => {
  const placeOf = (mark: string) => text.slice(0, text.indexOf(mark)).replace(/[[\]^]/g, "").length;
  const [one, other] = [new Y.Doc(), new Y.Doc()];
  const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), "remote");
  const meet = () => {
    send(one, other);
    send(other, one);
    const [mine, theirs] = [one, other].map((doc) => doc.getText("content").toString());
    return mine === theirs ? mine : `${mine} is not ${theirs}`;
  };
  one.getText("content").insert(0, text.replace(/[[\]^]/g, ""));
  meet();
  const [ada, ben] = [person(one.getText("content")), person(other.getText("content"))];
  ada.select(placeOf("["), placeOf("]"));
  ben.select(placeOf("^"));
  ada.press(key);
  if (!isAtOnce) meet();
  ben.type("TP");
  const both = meet();
  ada.history.undo();
  return [both, meet()];
};
