/**
 * What a workspace lets others do in it: the handle an add-on is given
 * (`WorkspaceHandle`, whose `AsideHandle` part an add-on's own panel is also
 * handed) and the hands the tutor's code tools are given (`CodeHands`).
 *
 * Both reach files the same way, by path -- open it in the dock and wait for
 * it, find its editor, mark lines in it -- so that is one thing here,
 * `createReach`, and the two handles are built over it. `Workspace.svelte`
 * builds all three once its dock is up.
 */
import type { editor } from "monaco-editor";
import type { Output } from "../kernels/python";
import type { Workspace } from "../wsfs";
import type { Events, WorkspaceAddOn, WorkspaceEvents, WorkspaceHandle } from "../addons";
import { placeOf, TUTOR_ORIGIN, type ApplyResult, type CodeHands } from "../tutor/code.svelte";
import type { Id, Model as FileTreeModel } from "./tree-model";
import { runOutOfSight, type KernelPool } from "./kernels";
import type { OpenFile, SharedTextFile } from "./open-file.svelte";
import { lineFeeds } from "../line-ends";
import { nameOf } from "./paths";
import type { EntrySnapshot, Snapshot, SnapshotOptions } from "./snapshot";

/**
 * What a host's own side panel (an add-on's `aside`) may ask of this
 * workspace. Narrow on purpose: an activity that runs in stages needs the
 * code stored before it moves on, and a way to point at lines. An add-on's
 * `WorkspaceHandle` is this and more (`lib/addons`).
 */
export type AsideHandle = {
  /** Store whatever is typed and not yet saved, and wait for the server to
   *  answer -- at most `ms`. Text already sent is left to arrive on its own. */
  settle: (ms?: number) => Promise<void>;
  /** Open `path` in the dock (or bring it forward), as a click in the tree would. */
  open: (path: string) => Promise<void>;
  /**
   * Run `path` as it is on screen, out of sight: nothing in its terminal,
   * nothing recorded as a run. `input()` is answered from `inputs` in order
   * (then with nothing), echoed into the output as the terminal would. A run
   * still going after `ms` is interrupted. Undefined if there is no such file.
   */
  run: (
    path: string,
    inputs: string[],
    ms?: number,
  ) => Promise<{ code: string; outputs: Output.Specific[]; finished: boolean } | undefined>;
  /** Open `path` and mark lines `from` to `to` for `ms` milliseconds, or
   *  until the function this resolves to is called. */
  highlight: (path: string, from: number, to: number, ms: number) => Promise<() => void>;
};

/** A file reached by its path: opened, its editor found, lines in it marked. */
export type Reach = {
  /**
   * The entry at `path`, opened. Waits for it to exist: a workspace made a
   * moment ago may not have its starter files in the index yet.
   */
  openPath: (path: string) => Promise<EntrySnapshot | undefined>;
  /**
   * The open file at `path` and its editor, once both are there: opened
   * if it was not, and waited for -- a file opened a moment ago has no
   * editor yet. The editor is undefined for a file shown in an editor of
   * its own (a deck, a notebook) rather than as text.
   */
  openEditor: (
    path: string,
  ) => Promise<{ open: SharedTextFile; editor: editor.IStandaloneCodeEditor | undefined } | undefined>;
  /** Lines `from` to `to` of `path`, opened and marked for `ms`; what clears them, or undefined if it never opened. */
  markLines: (path: string, from: number, to: number, ms: number) => Promise<(() => void) | undefined>;
};

/** How files are reached by path in one workspace. See {@link Reach}. */
export const createReach = ({
  snapshot,
  openFiles,
  openEntry,
}: {
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** Open an entry in the dock, or bring its tab forward. */
  openEntry: (entry: FileTreeModel.Entry) => Promise<void>;
}): Reach => {
  const openPath = async (path: string) => {
    /** The very path first: a file of the same name in another folder may come before it. */
    const find = () => {
      const { entries } = snapshot();
      return entries.find((one) => one.path === path) ?? entries.find((one) => nameOf(one.path) === nameOf(path));
    };
    let entry = find();
    for (let tries = 0; !entry && tries < 100; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      entry = find();
    }
    if (entry) await openEntry({ id: entry.entry, path: entry.path });
    return entry;
  };

  const openEditor = async (path: string) => {
    const entry = await openPath(path);
    if (!entry) return undefined;
    let open = openFiles.get(entry.entry)?.sharedText;
    for (let tries = 0; !(open?.room && open.editor) && tries < 50; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      open = openFiles.get(entry.entry)?.sharedText;
    }
    return open && { open, editor: open.editor };
  };

  const markLines = async (path: string, from: number, to: number, ms: number) => {
    const editor = (await openEditor(path))?.editor;
    if (!editor) return undefined;
    const marks = editor.createDecorationsCollection([
      {
        range: { startLineNumber: from, startColumn: 1, endLineNumber: to, endColumn: 1 },
        options: {
          isWholeLine: true,
          className: "wsfs-hinted-line",
          linesDecorationsClassName: "wsfs-hinted-gutter",
        },
      },
    ]);
    editor.revealLinesInCenterIfOutsideViewport(from, to);
    const timer = setTimeout(() => marks.clear(), ms);
    return () => (clearTimeout(timer), marks.clear());
  };

  return { openPath, openEditor, markLines };
};

/**
 * WHAT AN ADD-ON IS HANDED, and its panel (`aside`) too: built whether or
 * not there are any, since building it does nothing until it is called.
 */
export const addonHandle = ({
  workspace,
  snapshot,
  openFiles,
  reach: { openPath, markLines },
  events,
  askTheTutor,
  kernels,
}: {
  workspace: Pick<Workspace, "read">;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  reach: Reach;
  /** What the add-ons hear. */
  events: Events<WorkspaceEvents>;
  /** Put a question to the tutor, as `tutor-question.ts` does. */
  askTheTutor: (text: string, extra: { context?: string }) => Promise<void>;
  /** The Python kernels, asked for only when a run needs one. */
  kernels: () => KernelPool;
}): WorkspaceHandle => ({
  on: (event, listener) => events.on(event, listener),
  readFileOnScreen: () => {
    const first = snapshot().visible.at(0);
    if (first === undefined) return undefined;
    const text = openFiles.get(first.entry)?.sharedText?.source ?? "";
    return { entry: first.entry, path: first.path, text };
  },
  tutor: { ask: (prompt, context) => askTheTutor(prompt, { context }) },
  settle: async (ms = 8_000) => {
    /**
     * DIRTY FILES ONLY, as `keepWhatWasTyped` does: a file whose text
     * has already left needs nothing, and storing it again anyway would
     * be a second write of identical text that nothing else here makes.
     */
    const stores = [...openFiles.values()].map((open) =>
      open.sharedText?.dirty ? open.sharedText.store().catch(() => undefined) : undefined,
    );
    await Promise.race([
      Promise.all(stores),
      new Promise((resolve) => setTimeout(resolve, ms)),
    ]);
  },
  open: async (path) => void (await openPath(path)),
  run: async (path, inputs, ms = 20_000) => {
    const entry = await openPath(path);
    if (!entry) return undefined;
    let code = openFiles.get(entry.entry)?.sharedText?.source;
    for (let tries = 0; code === undefined && tries < 50; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      code = openFiles.get(entry.entry)?.sharedText?.source;
    }
    if (code === undefined) {
      const read = await workspace.read(entry.path).catch(() => undefined);
      code = read?.kind === "text" ? read.text : "";
    }
    const source = code;
    const { outputs, finished } = await runOutOfSight(kernels(), {
      code: source,
      path: entry.path,
      inputs,
      ms,
    });
    return { code: source, outputs, finished };
  },
  highlight: async (path, from, to, ms) => (await markLines(path, from, to, ms)) ?? (() => {}),
});

/** How long lines the tutor points at stay marked. */
const SHOWN_MS = 30_000;

/**
 * WHAT THE TUTOR'S CODE TOOLS MAY DO HERE (`tutor/code.svelte.ts`):
 * point at lines, and -- when the student presses a proposal's Apply --
 * change a file or make one. The same limits as the student's own: a
 * read-only workspace, or a file an add-on keeps read-only, is refused
 * before anything is offered, and again when Apply is pressed.
 */
export const codeHands = ({
  workspace,
  snapshot,
  openFiles,
  reach: { openPath, openEditor, markLines },
  reportAction,
  limits,
}: {
  workspace: Pick<Workspace, "read" | "index" | "folder" | "create">;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  reach: Reach;
  /** Said to the add-ons as `action`. */
  reportAction: (kind: string, what?: Record<string, unknown>) => void;
  /**
   * What the student may not change, read each time it is asked: a
   * read-only workspace, an add-on's own panel in place of the chat, and
   * the add-ons that may keep a file read-only.
   */
  limits: () => { readonly: boolean; aside: boolean; addons: readonly WorkspaceAddOn[] };
}): CodeHands => {
  const hands: CodeHands = {
    files: () => snapshot().entries.map((one) => one.path),
    refusal: (path) => {
      const { readonly, aside, addons } = limits();
      if (readonly) return "this workspace is read-only";
      if (aside) return "files cannot be changed from the chat in this activity";
      if (addons.some((addon) => addon.readonly?.(path) === true)) return "this file is read-only here";
      return undefined;
    },
    text: async (path) => {
      const entry = snapshot().entries.find((one) => one.path === path);
      if (!entry) return undefined;
      const open = openFiles.get(entry.entry)?.sharedText;
      if (open) return open.source;
      const read = await workspace.read(path).catch(() => undefined);
      return read?.kind === "text" ? read.text : undefined;
    },
    show: async (path, from, to) => (await markLines(path, from, to, SHOWN_MS)) !== undefined,
    /**
     * THROUGH THE EDITOR, as one step of its undo history, so one Ctrl-Z
     * takes it back. Made in the editor, it is the binding's edit like any
     * keystroke, which is what the editor's history (`SharedUndo`) holds;
     * written into the shared `Y.Text` instead, it would be nobody's to
     * undo, and Ctrl-Z would take back the student's last keystroke rather
     * than this. The binding carries the change into the shared text.
     * A file with no text editor (a deck shown as cards) is written in
     * its shared text with {@link TUTOR_ORIGIN}; its own editor's undo
     * covers it there.
     */
    apply: async (path, find, replace): Promise<ApplyResult> => {
      const refusal = hands.refusal(path);
      if (refusal) return { ok: false, why: refusal };
      /** `openEditor` would settle for a file of the same name, which this change was not offered for. */
      if (!hands.files().includes(path)) return { ok: false, why: `${path} is no longer there` };
      const target = await openEditor(path);
      const room = target?.open.room;
      if (!target || !room) return { ok: false, why: `${path} could not be opened` };
      const { open, editor } = target;
      const model = editor?.getModel();
      const text = model ? model.getValue() : room.text.toString();
      const at = placeOf(text, find);
      if (typeof at === "string") return { ok: false, why: `${path} has changed since: ${at}` };
      if (editor && model) {
        const start = model.getPositionAt(at);
        const end = model.getPositionAt(at + find.length);
        open.file.syncUndo?.stopCapturing();
        editor.pushUndoStop();
        const isApplied = editor.executeEdits("tutor", [
          {
            range: {
              startLineNumber: start.lineNumber,
              startColumn: start.column,
              endLineNumber: end.lineNumber,
              endColumn: end.column,
            },
            text: replace,
            forceMoveMarkers: true,
          },
        ]);
        editor.pushUndoStop();
        open.file.syncUndo?.stopCapturing();
        if (!isApplied) return { ok: false, why: "the editor is read-only" };
        const after = model.getPositionAt(at + replace.length);
        editor.setPosition(after);
        editor.revealLinesInCenterIfOutsideViewport(start.lineNumber, after.lineNumber);
        editor.focus();
      } else {
        const sharedText = room.text;
        sharedText.doc?.transact(() => {
          sharedText.delete(at, find.length);
          sharedText.insert(at, lineFeeds(replace));
        }, TUTOR_ORIGIN);
      }
      /** A programmatic change, which `UserEdits` rightly does not count as typing: stored by saying so. */
      open.reportWrite();
      reportAction("tutor change applied", { path });
      return { ok: true };
    },
    create: async (path, content): Promise<ApplyResult> => {
      const refusal = hands.refusal(path);
      if (refusal) return { ok: false, why: refusal };
      const index = workspace.index();
      if (index.at(path)) return { ok: false, why: `${path} already exists` };
      try {
        const parts = path.split("/");
        for (let depth = 1; depth < parts.length; depth += 1) {
          const folder = parts.slice(0, depth).join("/");
          if (!workspace.index().at(folder)) workspace.folder(folder);
        }
        workspace.create(path, content);
      } catch (reason) {
        return { ok: false, why: reason instanceof Error ? reason.message : String(reason) };
      }
      reportAction("tutor file created", { path });
      void openPath(path);
      return { ok: true };
    },
  };
  return hands;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `handles.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { applyIn, openIn } from "./handles.harness";

declare namespace createReach {
  /** the file at that very path, though another of the same name comes first; failing that, one of that name */
  export type OpenPath = Table<
    typeof openIn,
    [
      [args: [paths: ["old/main.py", "main.py"], path: "main.py"], expected: ["main.py"]],
      [args: [paths: ["src/util.py", "main.py"], path: "util.py"], expected: ["src/util.py"]],
    ]
  >;
}

declare namespace codeHands {
  /** a change is made to the file it was offered for, never to another of the same name once that one has gone */
  export type FileHasGone = Expect<
    Invoke<typeof applyIn, [paths: ["old/main.py"], path: "main.py"]>,
    "=",
    { outcome: { ok: false; why: "main.py is no longer there" }; opened: [] }
  >;
}
