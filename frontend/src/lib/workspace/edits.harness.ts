/**
 * What `edits.ts`'s tests call: a `UserEdits` watching an editor stood in for
 * by what it reports, bound to a shared text the way `EditorBinding` binds one. No
 * monaco. Imported by `edits.ts` as a type only.
 */
import * as Y from "yjs";

import { SharedUndo } from "../editors/code/undo";
import { UserEdits } from "./edits";

type WatchedEditor = ConstructorParameters<typeof UserEdits>[0];

/**
 * An editor and its binding, as `UserEdits` sees them. The binding does what
 * the real one does: writes the model's changes into the text under its own
 * origin, and puts every other change to the text into the model from inside
 * the transaction's cleanup -- reading the event's `delta` first, which is a
 * transaction of its own.
 */
const createBoundEditor = () => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, "print('hi')\n");
  const model = {};
  const listeners: ((event: unknown) => void)[] = [];
  const editor = {
    getModel: () => model,
    hasTextFocus: () => true,
    onDidPaste: () => ({ dispose() {} }),
    onDidChangeModelContent: (listener: (event: unknown) => void) => (listeners.push(listener), { dispose() {} }),
  } as unknown as WatchedEditor;
  const binding = { ytext: text, monacoModel: model };
  let version = 1;
  /** The model reporting one change, and what VS Code says caused it. */
  const reportChange = (source: string, kind?: string) =>
    listeners.forEach((listener) =>
      listener({
        changes: [{ text: "x", rangeLength: 0, rangeOffset: 0 }],
        versionId: (version += 1),
        isFlush: false,
        isUndoing: false,
        isRedoing: false,
        detailedReasons: [{ metadata: { source, kind } }],
      }),
    );
  text.observe((event, transaction) => {
    if (transaction.origin === binding) return;
    void event.delta;
    reportChange("applyEdits");
  });
  /** A keystroke: the model changes, then the binding writes it into the text. */
  const type = (characters: string) => {
    reportChange("cursor", "type");
    doc.transact(() => text.insert(text.length, characters), binding);
  };
  return { doc, text, editor, binding, type };
};

/**
 * One person types, somebody else's edit arrives, this app writes into the
 * text, and the person presses Ctrl+Z and Ctrl+Y (their editor's
 * `SharedUndo`): what `UserEdits` made of each, in order.
 */
export const nameEachInTurn = () => {
  const { doc, text, editor, binding, type } = createBoundEditor();
  const edits = new UserEdits(editor, text);
  const outcomes: string[] = [];
  edits.subscribe({ edit: (edit) => outcomes.push(edit.did), ignoredChange: (why) => outcomes.push(why) });
  const history = new SharedUndo(text, binding);

  type("x");

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  peer.getText("content").insert(0, "# a peer\n");
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), "provider");

  doc.transact(() => text.insert(0, "#"), "this app");

  history.undo();
  history.redo();
  return outcomes;
};
