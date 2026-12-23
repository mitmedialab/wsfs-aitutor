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
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from "y-protocols/awareness";

import { UserEdits, type UserEdit } from "../../workspace/edits";
import { EditableFile } from "./models.svelte";
import { Editor } from "./index";
import { defaultIndexURL } from "../../kernels/python/pyodide/index-url";

export { sleep } from "$lib/harness";

/**
 * A file whose shared text is there before its editor is, as a file whose room
 * opened first is, and the editor's props: `onEditor` watches the person's
 * edits the way the workspace does (`UserEdits`). `events` is the order the
 * editor was watched and bound in; `edits` what the watching reported. Not
 * `isShared`, it is a file whose room has not opened.
 */
export const createSharedFile = (name: string, source = "print('hi')\n", { isShared = true } = {}) => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, source);
  const events: ("editor" | "binding")[] = [];
  const edits: UserEdit[] = [];
  const file = new EditableFile({
    name,
    parent: { path: "/home/pyodide" },
    source,
    sourceSync: isShared ? text : undefined,
  });
  return {
    file,
    text,
    events,
    edits,
    onEditor: (editor: monaco.editor.IStandaloneCodeEditor) => {
      events.push("editor");
      const userEdits = new UserEdits(editor, isShared ? text : undefined);
      userEdits.subscribe({ edit: (edit) => edits.push(edit) });
      return userEdits;
    },
    onBinding: () => void events.push("binding"),
  };
};

/**
 * One whose room is open and one whose room is not. Made here rather than in
 * the snippet: a path derived while a template is being drawn does not follow
 * its file's name afterwards.
 */
export const toBeRenamed = {
  shared: createSharedFile("renamed-shared.py", ""),
  alone: createSharedFile("renamed-alone.py", "", { isShared: false }),
};

/** A file about to be renamed, and the one then made under the name it had. Made here for the same reason. */
export const sameNameTwice = {
  renamed: createSharedFile("same-name.py", "work that matters\n"),
  made: createSharedFile("same-name.py", ""),
};

/** Every editor there is inside `host`, on screen or not. */
export const editorsIn = (host: HTMLElement) =>
  monaco.editor.getEditors().filter((editor) => host.contains(editor.getContainerDomNode()));

/**
 * The editor inside `host`, the first moment a page task can see it: checked
 * once a millisecond, which is as soon as a person's keystroke could arrive.
 *
 * Looked for on the page before monaco is asked: asking it anything before
 * the first editor has brought the services up brings up the wrong ones.
 */
export const editorIn = (host: HTMLElement, ms = 30_000) =>
  new Promise<monaco.editor.ICodeEditor>((resolve, reject) => {
    const until = Date.now() + ms;
    const look = () => {
      const shown = host.querySelector(".monaco-editor") !== null;
      const editor = shown ? monaco.editor.getEditors().find((one) => host.contains(one.getContainerDomNode())) : undefined;
      if (editor) return resolve(editor);
      if (Date.now() > until) return reject(new Error("no editor appeared"));
      setTimeout(look, 1);
    };
    look();
  });

/**
 * Type `letters` a key at a time, about as fast as anybody does, each into
 * whichever editor has the keyboard as it is struck -- or into nothing.
 */
export const typeAtWhateverHasFocus = async (letters: string) => {
  for (const text of letters) {
    monaco.editor
      .getEditors()
      .find((editor) => editor.hasTextFocus())
      ?.trigger("keyboard", "type", { text });
    await new Promise((next) => setTimeout(next, 30));
  }
};

/** Resolves once `ready` says so, checked every 20ms, or fails after `ms`. */
export const until = async (ready: () => boolean, ms = 30_000) => {
  const by = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > by) throw new Error("never happened");
    await new Promise((next) => setTimeout(next, 20));
  }
};

/**
 * Two people with one file open, each in an editor of their own: two copies
 * of its text and two awarenesses that hear each other at once, as a room's
 * members do. Ada is client 7 and gave her name; Ben is client 8 and gave
 * none. Each file is named for its person, so the two editors are on two
 * models, as on two machines.
 */
export const twoPeople = (source = "print('hello')\nprint('bye')\n") => {
  const RELAY = "relay";
  const people = (
    [
      [7, "Ada"],
      [8, ""],
    ] as const
  ).map(([client, name]) => {
    const doc = new Y.Doc();
    doc.clientID = client;
    const text = doc.getText("content");
    const awareness = new Awareness(doc);
    const file = new EditableFile({ name: `${name || "ben"}-${client}.py`, parent: { path: "/home/pyodide" }, source });
    return { doc, text, awareness, file, name };
  });
  const [ada, ben] = people;
  ada.text.insert(0, source);
  Y.applyUpdate(ben.doc, Y.encodeStateAsUpdate(ada.doc), RELAY);
  for (const [one, other] of [
    [ada, ben],
    [ben, ada],
  ]) {
    one.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== RELAY) Y.applyUpdate(other.doc, update, RELAY);
    });
    one.awareness.on("update", ({ added, updated, removed }: Record<string, number[]>, origin: unknown) => {
      if (origin !== RELAY)
        applyAwarenessUpdate(other.awareness, encodeAwarenessUpdate(one.awareness, [...added, ...updated, ...removed]), RELAY);
    });
  }
  for (const one of people) {
    one.file.sourceSync = one.text;
    one.file.presence = { awareness: one.awareness, name: one.name };
  }
  return { ada, ben };
};

/**
 * A file that imports a package, on a page whose editor is given Pyodide's
 * index -- as the workspace gives it -- before the editor opens.
 */
export const importingNumpy = (name: string, source: string) => {
  Editor.providePackages(defaultIndexURL);
  return { file: new EditableFile({ name, parent: { path: "/home/pyodide" }, source }) };
};

/** The messages of the problems shown in `editor`'s file now. */
export const problemsIn = (editor: monaco.editor.ICodeEditor) =>
  monaco.editor.getModelMarkers({ resource: editor.getModel()!.uri }).map(({ message }) => message);
