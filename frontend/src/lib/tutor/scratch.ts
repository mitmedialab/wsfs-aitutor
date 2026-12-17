/**
 * The tutor's own kernel's files: in memory, never the student's.
 *
 * `run_python` runs among none of its own; `run_file` (see
 * `backend/llms/tutor/mounts.py`) runs one of the tutor's files from
 * `/tutor` among a copy of the student's, as if dropped into their
 * workspace, with the rest of the tutor's files beside it -- all sent with
 * the call.
 */
import type { Contents } from "../kernels/python";

/**
 * A filesystem in memory, gone with the page, over `files` keyed by
 * `/`-separated path: folders are whatever paths hold files under them.
 * Real enough for the kernel's own setup (which writes a file into its
 * root), for code that saves a figure, and for importing one file from
 * another.
 */
export function scratch(files: Map<string, Contents>) {
  const sized = (held: Contents) =>
    typeof held === "string" ? new TextEncoder().encode(held).byteLength : held.byteLength;
  const top = (path: string) => path === "" || path === "/" || path === ".";
  const folder = (path: string) =>
    top(path) || [...files.keys()].some((one) => one.startsWith(`${path}/`));
  const children = (path: string) => {
    const prefix = top(path) ? "" : `${path}/`;
    const names = new Set<string>();
    for (const one of files.keys())
      if (one.startsWith(prefix)) names.add(one.slice(prefix.length).split("/")[0]);
    return [...names];
  };
  return {
    get: (path: string) =>
      files.has(path) ? files.get(path) : folder(path) ? { directory: true as const } : undefined,
    listDirectory: (path: string) => (folder(path) ? children(path) : undefined),
    stat: (path: string) => {
      const one = files.get(path);
      if (one !== undefined) return { size: sized(one), directory: false };
      return folder(path) ? { size: 0, directory: true } : undefined;
    },
    put: (path: string, value: Contents | null) => {
      if (value !== null) files.set(path, value);
    },
    delete: (path: string) => {
      for (const one of [...files.keys()])
        if (one === path || one.startsWith(`${path}/`)) files.delete(one);
    },
  };
}

/** What the server sends with a `run_file` call (`mounts.Desk.prepare_run`). */
export type RunFile = {
  /** The file to run, as the model named it: `/tutor/check.py`. */
  path: string;
  /** The same file, where it is among `files`: `check.py`. */
  file: string;
  /** Every text file in /tutor, by its path inside it. */
  files: Record<string, string>;
  /** A copy of the student's text files, as they were when they asked. */
  workspace: Record<string, string>;
  /** Files too large to send, by path. */
  left_out?: string[];
};

/**
 * The kernel's files for one `run_file`: a copy of the student's, as their
 * own kernel lays them out, with the tutor's laid over them -- so the
 * tutor's file imports theirs by name (`from main import average`) and its
 * own the same way, and opens their data files as they would. A tutor's file
 * with the same path as one of theirs is used instead; those are `shadowed`.
 */
export const filesForRun = (run: RunFile) => {
  const files = new Map<string, Contents>();
  for (const [path, text] of Object.entries(run.workspace ?? {})) files.set(path, text);
  const shadowed: string[] = [];
  for (const [path, text] of Object.entries(run.files ?? {})) {
    if (files.has(path)) shadowed.push(path);
    files.set(path, text);
  }
  return { files, shadowed: shadowed.sort() };
};


// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { laidOut, looked, putThenDeleted } from "./scratch.harness";

declare namespace filesForRun {
  /** the student's files where their own kernel has them, the tutor's beside them */
  export type Laid = Table<
    typeof laidOut,
    [
      [
        args: [{ path: "/tutor/check.py"; file: "check.py"; files: { "check.py": "import main"; "lib/util.py": "" }; workspace: { "main.py": "x = 1"; "src/a.py": "" } }],
        expected: { paths: ["check.py", "lib/util.py", "main.py", "src/a.py"]; shadowed: []; main: "x = 1" },
      ],
      /** a tutor's file of the same path as one of theirs is used instead, and said to be */
      [
        args: [{ path: "/tutor/main.py"; file: "main.py"; files: { "main.py": "print(1)" }; workspace: { "main.py": "x = 1" } }],
        expected: { paths: ["main.py"]; shadowed: ["main.py"]; main: "print(1)" },
      ],
    ]
  >;
}

declare namespace scratch {
  /** folders are whatever paths hold files under them; the top is always one */
  export type Folders = Table<
    typeof looked,
    [
      [args: [""], expected: { listed: ["check.py", "lib", "main.py", "src"]; stat: { size: 0; directory: true } }],
      [args: ["lib"], expected: { listed: ["util.py"]; stat: { size: 0; directory: true } }],
      [args: ["src"], expected: { listed: ["a.py"]; stat: { size: 0; directory: true } }],
      /** a file's size is its bytes, not its characters */
      [args: ["check.py"], expected: { listed: undefined; stat: { size: 4; directory: false } }],
      [args: ["li"], expected: { listed: undefined; stat: undefined }],
    ]
  >;

  /** a folder deleted takes everything in it */
  export type Deleted = Expect<
    Invoke<typeof putThenDeleted, []>,
    "=",
    { afterPut: ["out/a.txt", "out/b/c.txt", "outside.txt"]; afterDelete: ["outside.txt"] }
  >;
}
