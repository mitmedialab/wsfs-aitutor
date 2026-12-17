/**
 * The tutor's own kernel's files: in memory, never the student's.
 *
 * `run_python` runs among none of its own; `run_file` (see
 * `backend/llms/tutor/mounts.py`) runs one of the tutor's files from
 * `/tutor` among a copy of the student's files, as their own runs do, with
 * every one of the tutor's folders at its own path -- all sent with the call.
 * What the run wrote in the tutor's writable folders goes back with the
 * result, and the server keeps it; nothing else it does is kept.
 */
import type { Contents } from "../kernels/python";

/**
 * A filesystem in memory, gone with the page, over `files` keyed by
 * `/`-separated path: folders are whatever paths hold files under them, and
 * those made empty with `mkdir`. Real enough for the kernel's own setup
 * (which writes a file into its root), for code that saves a figure, and for
 * importing one file from another.
 */
export function scratch(files: Map<string, Contents>) {
  const emptyFolders = new Set<string>();
  const byteSize = (value: Contents) =>
    typeof value === "string" ? new TextEncoder().encode(value).byteLength : value.byteLength;
  const isTop = (path: string) => path === "" || path === "/" || path === ".";
  const isFolder = (path: string) =>
    isTop(path) ||
    emptyFolders.has(path) ||
    [...files.keys(), ...emptyFolders].some((one) => one.startsWith(`${path}/`));
  const children = (path: string) => {
    const prefix = isTop(path) ? "" : `${path}/`;
    const names = new Set<string>();
    for (const one of [...files.keys(), ...emptyFolders])
      if (one.startsWith(prefix)) names.add(one.slice(prefix.length).split("/")[0]);
    return [...names];
  };
  return {
    get: (path: string) =>
      files.has(path) ? files.get(path) : isFolder(path) ? { directory: true as const } : undefined,
    listDirectory: (path: string) => (isFolder(path) ? children(path) : undefined),
    stat: (path: string) => {
      const value = files.get(path);
      if (value !== undefined) return { size: byteSize(value), directory: false };
      return isFolder(path) ? { size: 0, directory: true } : undefined;
    },
    /** A file's contents, or `null` for a folder (`mkdir`). */
    put: (path: string, value: Contents | null) => {
      if (value === null) emptyFolders.add(path);
      else files.set(path, value);
    },
    delete: (path: string) => {
      for (const one of [...files.keys()])
        if (one === path || one.startsWith(`${path}/`)) files.delete(one);
      for (const one of [...emptyFolders])
        if (one === path || one.startsWith(`${path}/`)) emptyFolders.delete(one);
    },
  };
}

/** What the server sends with a `run_file` call (`mounts.FolderWriter.prepare_run`). */
export type RunFile = {
  /** The file to run, as the model named it: `/tutor/check.py`. */
  path: string;
  /** A copy of the student's text files, as they were when they asked. */
  workspace: Record<string, string>;
  /** Every folder the tutor has, by where it is (`/course`), with its text files. */
  folders: Record<string, Record<string, string>>;
  /** The folders whose changes are kept: `/tutor`, `/memory`. */
  writable: string[];
  /** Files too large to send, by whole path. */
  left_out?: string[];
};

/** Where the tutor's folders are in the run's filesystem, beside the student's files. */
export const FOLDERS = ".folders";

/** Where a folder's files are in the run's filesystem: `/tutor` is `.folders/tutor`. */
export const placeOf = (folder: string) => `${FOLDERS}/${folder.replace(/^\/+/, "")}`;

/** The path the tutor knows a file in the run's filesystem by: `.folders/tutor/a.py` is `/tutor/a.py`. */
export const tutorPathOf = (path: string) =>
  path.startsWith(`${FOLDERS}/`) ? path.slice(FOLDERS.length) : path;

/**
 * The kernel's files for one `run_file`: a copy of the student's at the top,
 * where their own kernel has them, so the tutor's file imports theirs by
 * name (`from main import average`) and opens their data files as they
 * would; and every folder under `FOLDERS`, which `linkFolders` makes
 * reachable at its own path (`/course/data.csv`). `before` is a copy of the
 * same, to tell afterwards what the run changed (`changesOf`).
 */
export const filesForRun = (run: RunFile) => {
  const files = new Map<string, Contents>();
  for (const [path, text] of Object.entries(run.workspace ?? {})) files.set(path, text);
  for (const [folder, inside] of Object.entries(run.folders ?? {}))
    for (const [path, text] of Object.entries(inside)) files.set(`${placeOf(folder)}/${path}`, text);
  return { files, before: new Map(files) };
};

/**
 * Python that makes each folder reachable at its own path: a folder for it
 * under `FOLDERS`, and a link at the top of the filesystem (`/course`) to
 * it. Run before the tutor's file, in the same kernel.
 */
export const linkFolders = (folders: string[], root = "/home/pyodide") =>
  [
    "import os as _os",
    ...folders.map((folder) => {
      const name = folder.replace(/^\/+/, "");
      const target = `${root}/${FOLDERS}/${name}`;
      return (
        `_os.makedirs(${JSON.stringify(target)}, exist_ok=True)\n` +
        `if not _os.path.lexists(${JSON.stringify(`/${name}`)}): _os.symlink(${JSON.stringify(target)}, ${JSON.stringify(`/${name}`)})`
      );
    }),
    "del _os",
  ].join("\n");

/** What a run changed, as the server is told it. */
export type RunChanges = {
  /** Text written in a writable folder, by the tutor's path for it. */
  written: Record<string, string>;
  /** Files deleted from a writable folder, by the tutor's path. */
  deleted: string[];
  /** Everything else it changed, which is not kept: the student's files, a read-only folder, bytes. */
  not_kept: string[];
};

/** The kernel's own leftovers, never anybody's change: packages it marked, compiled modules. */
const isLeftover = (path: string, value: Contents | undefined) =>
  path.split("/").includes("__pycache__") ||
  path.endsWith(".pyc") ||
  (path.split("/").pop() === "__init__.py" && (value === "" || (value instanceof Uint8Array && value.byteLength === 0)));

/**
 * What a run did to its files, by comparing them with `before`: what it
 * wrote or deleted in a writable folder, and what else it changed.
 */
export const changesOf = (
  before: Map<string, Contents>,
  after: Map<string, Contents>,
  writable: string[],
): RunChanges => {
  const keptIn = (path: string) => writable.some((folder) => path.startsWith(`${placeOf(folder)}/`));
  const changes: RunChanges = { written: {}, deleted: [], not_kept: [] };
  for (const [path, value] of after) {
    const earlier = before.get(path);
    if (earlier !== undefined && sameContents(earlier, value)) continue;
    if (earlier === undefined && isLeftover(path, value)) continue;
    if (keptIn(path) && typeof value === "string") changes.written[tutorPathOf(path)] = value;
    else changes.not_kept.push(tutorPathOf(path) + (typeof value === "string" ? "" : " (not text)"));
  }
  for (const path of before.keys()) {
    if (after.has(path)) continue;
    if (keptIn(path)) changes.deleted.push(tutorPathOf(path));
    else changes.not_kept.push(`${tutorPathOf(path)} (deleted)`);
  }
  changes.written = Object.fromEntries(Object.entries(changes.written).sort(([a], [b]) => (a < b ? -1 : 1)));
  changes.deleted.sort();
  changes.not_kept.sort();
  return changes;
};

const sameContents = (a: Contents, b: Contents) => {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
};

/** A path in the run's filesystem, said as the tutor knows it, in what a run printed. */
export const tutorPaths = (text: string, root = "/home/pyodide") =>
  text.replaceAll(`${root}/${FOLDERS}/`, "/").replaceAll(`${root}/`, "");


// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { changed, laidOut, linked, looked, mkdirThenListed, putThenDeleted, spoken } from "./scratch.harness";

declare namespace filesForRun {
  /** the student's files at the top, as their own kernel has them; each folder under .folders */
  export type Laid = Expect<
    Invoke<typeof laidOut, []>,
    "=",
    {
      paths: [".folders/course/README.md", ".folders/tutor/check.py", ".folders/tutor/lib/util.py", "main.py", "src/a.py"];
      main: "x = 1";
      check: "import main";
    }
  >;
}

declare namespace linkFolders {
  /** each folder gets a place under .folders and a link at its own path */
  export type Linked = Expect<
    Invoke<typeof linked, []>,
    "=",
    [
      "import os as _os",
      '_os.makedirs("/home/pyodide/.folders/course", exist_ok=True)',
      'if not _os.path.lexists("/course"): _os.symlink("/home/pyodide/.folders/course", "/course")',
      '_os.makedirs("/home/pyodide/.folders/tutor", exist_ok=True)',
      'if not _os.path.lexists("/tutor"): _os.symlink("/home/pyodide/.folders/tutor", "/tutor")',
      "del _os",
    ]
  >;
}

declare namespace changesOf {
  /** writes and deletes in /tutor are kept; the student's files, /course, bytes, and the kernel's own leftovers are not */
  export type Changed = Expect<
    Invoke<typeof changed, []>,
    "=",
    {
      written: { "/tutor/check.py": "print(2)"; "/tutor/out.csv": "n\n1\n" };
      deleted: ["/tutor/old.txt"];
      not_kept: ["/course/README.md", "/tutor/plot.png (not text)", "data.csv (deleted)", "main.py"];
    }
  >;
}

declare namespace tutorPaths {
  /** a traceback names files as the tutor knows them */
  export type Spoken = Expect<
    Invoke<typeof spoken, []>,
    "=",
    'File "/tutor/check.py", line 2, in <module>; File "main.py", line 1'
  >;
}

declare namespace scratch {
  /** folders are whatever paths hold files under them; the top is always one */
  export type Folders = Table<
    typeof looked,
    [
      [args: [""], expected: { listed: [".folders", "main.py", "src"]; stat: { size: 0; directory: true } }],
      [args: [".folders/tutor"], expected: { listed: ["check.py", "lib"]; stat: { size: 0; directory: true } }],
      [args: ["src"], expected: { listed: ["a.py"]; stat: { size: 0; directory: true } }],
      /** a file's size is its bytes, not its characters */
      [args: [".folders/tutor/check.py"], expected: { listed: undefined; stat: { size: 2; directory: false } }],
      [args: ["sr"], expected: { listed: undefined; stat: undefined }],
    ]
  >;

  /** a folder deleted takes everything in it */
  export type Deleted = Expect<
    Invoke<typeof putThenDeleted, []>,
    "=",
    { afterPut: ["out/a.txt", "out/b/c.txt", "outside.txt"]; afterDelete: ["outside.txt"] }
  >;

  /** a folder made empty is there to list and to write into, and goes when deleted */
  export type MadeEmpty = Expect<
    Invoke<typeof mkdirThenListed, []>,
    "=",
    { top: [".folders"]; inside: []; afterWrite: ["progress.md"]; afterDelete: undefined }
  >;
}
