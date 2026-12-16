/**
 * What `Editor.svelte`'s test snippets are handed, as `h`. Imported by the
 * component as a type only, so it never reaches a build.
 *
 * These tests run ON A PAGE ONLY (`npm run report`), never under Vitest:
 * monaco cannot be imported under jsdom, so `vite.config.ts` leaves this
 * component out of the Vitest run.
 */
import * as monaco from "monaco-editor";
import * as Y from "yjs";

import { UserEdits, type UserEdit } from "../../workspace/edits";
import { EditableFile } from "./models.svelte";

export { sleep } from "$lib/harness";

/**
 * A file whose shared text is there before its editor is, as a file whose room
 * opened first is, and the editor's props: `onEditor` watches the person's
 * edits the way the workspace does (`UserEdits`). `happened` is the order the
 * editor was watched and bound in; `edits` what the watching reported.
 */
export const shared = (name: string, source = "print('hi')\n") => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, source);
  const happened: ("watched" | "bound")[] = [];
  const edits: UserEdit[] = [];
  const file = new EditableFile({
    name,
    parent: { path: "/home/pyodide" },
    source,
    sourceSync: text,
  });
  return {
    file,
    text,
    happened,
    edits,
    onEditor: (editor: monaco.editor.IStandaloneCodeEditor) => {
      happened.push("watched");
      const watching = new UserEdits(editor, text);
      watching.subscribe({ edited: (edit) => edits.push(edit) });
      return watching;
    },
    onBinding: () => void happened.push("bound"),
  };
};

/**
 * The editor inside `host`, the first moment a page task can see it: checked
 * once a millisecond, which is as soon as a person's keystroke could arrive.
 *
 * Looked for on the page before monaco is asked: asking it anything before
 * the first editor has brought the services up brings up the wrong ones.
 */
export const editorIn = (host: HTMLElement, ms = 30_000) =>
  new Promise<monaco.editor.ICodeEditor>((found, failed) => {
    const until = Date.now() + ms;
    const look = () => {
      const shown = host.querySelector(".monaco-editor") !== null;
      const editor = shown ? monaco.editor.getEditors().find((one) => host.contains(one.getContainerDomNode())) : undefined;
      if (editor) return found(editor);
      if (Date.now() > until) return failed(new Error("no editor appeared"));
      setTimeout(look, 1);
    };
    look();
  });

/** Resolves once `ready` says so, checked every 20ms, or fails after `ms`. */
export const until = async (ready: () => boolean, ms = 30_000) => {
  const by = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > by) throw new Error("never happened");
    await new Promise((next) => setTimeout(next, 20));
  }
};
