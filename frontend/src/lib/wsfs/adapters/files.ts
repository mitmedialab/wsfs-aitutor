/**
 * The editor's view of the workspace.
 *
 * `FileProvider` wants paths and text and nothing else, which is most of what
 * makes it a good seam: the editor never learns that entries have ids, tokens,
 * or a queue behind them. What it does learn, promptly, is that a file changed
 * -- so imports resolve against what the tree actually holds rather than
 * against whatever was there when the editor mounted.
 */
import { makeChange, type FileOverride } from ".";
import { textOf } from "../content";
import type { Path } from "../paths";
import type { Workspace } from "../workspace";

/** A file appearing or disappearing. This provider never announces `changed`. */
export type Change = { path: Path; kind: "added" | "changed" | "removed" };
export type Listener = (change: Change) => void;
export type Unsubscribe = () => void;

/** The workspace as the editor sees it: file paths and their text. Made by {@link provider}. */
export type FileProvider = {
  /** Every file's path. Folders are left out; they are implied by what is in them. */
  paths: () => Iterable<Path>;
  /** The file's text: the override's, if it holds the file, else the workspace's. Rejects for a path that is not a file. */
  read: (path: Path) => Promise<string>;
  /** Write through the override if it takes it; else write to the workspace and wait for what the server says in the end. Rejects if it refuses. */
  write: (path: Path, text: string) => Promise<void>;
  /** Be told when a file appears or disappears. Returns the unsubscribe. */
  watch: (listen: Listener) => Unsubscribe;
};

const changesBetween = (before: Set<Path>, after: Set<Path>): Change[] => [
  ...[...after].filter((path) => !before.has(path)).map(createAddition),
  ...[...before].filter((path) => !after.has(path)).map(createRemoval),
];

const createAddition = (path: Path): Change => ({ path, kind: "added" });
const createRemoval = (path: Path): Change => ({ path, kind: "removed" });

/**
 * Files only. A folder is implied by what lives in it, and an editor's
 * filesystem refuses to hold a directory that was registered as a file --
 * which is what `notes/` becomes the moment anything is created inside it.
 */
const files = (workspace: Workspace): Path[] => {
  const index = workspace.index();
  return index.paths().filter((path) => index.at(path)?.type === "file");
};

/**
 * The editor's {@link FileProvider} over `workspace`. Reads and writes go to
 * `fileOverride` first, so a file with a shared document open is read from
 * and written through that document.
 */
export const provider = (
  workspace: Workspace,
  fileOverride?: FileOverride,
): FileProvider => ({
  paths: () => files(workspace),

  read: async (path) => {
    const open = fileOverride?.get(path);
    if (open !== undefined) return open.text;
    const payload = await workspace.read(path);
    if (payload === undefined) throw new Error(`No such file: ${path}`);
    return textOf(payload);
  },

  write: async (path, text) => {
    if (fileOverride?.put(path, text, undefined)) return;
    // Nobody stops an editor, and what it saves is wanted however late it is.
    await makeChange(workspace, { doing: "save", path, change: () => workspace.write(path, text), hold: () => () => undefined });
  },

  /**
   * Only appearances and disappearances are announced. Content changes reach
   * the editor through the document it holds open, and announcing them here
   * too would ask it to reload a buffer somebody is typing into.
   */
  watch: (listen) => {
    let previous = new Set(files(workspace));
    return workspace.watch(() => {
      const now = new Set(files(workspace));
      changesBetween(previous, now).forEach(listen);
      previous = now;
    });
  },
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { driveProvider } from "./adapters.harness";

declare namespace provider {
  /**
   * The editor's view: files only, read through the door when it is holding
   * one, written through it when it takes the write (and then NOT sent), and
   * only appearances and disappearances announced -- a content change
   * announced here would ask the editor to reload a buffer somebody is typing
   * into.
   */
  export type Provides = Expect<
    Invoke<typeof driveProvider, []>,
    "=",
    {
      paths: ["lib/made.py", "main.py"];
      read: "server's MAIN";
      /** the workspace refuses first, so the provider's own "No such file" is not what is said */
      missing: "No such entry: nope.py";
      requestOps: ["write", "create"];
      announcements: ["added lib/made.py"];
      door: { read: "typed, unsaved é"; takenPaths: ["main.py"]; requestsThroughIt: 0 };
    }
  >;
}
