/**
 * The tutor's own kernel's files: in memory, never the student's.
 *
 * `run_python` runs among none of its own; `run_file` (see
 * `backend/llms/tutor/mounts.py`) runs one of the tutor's files from
 * `/tutor`, among the rest of them and a copy of the student's, all sent
 * with the call.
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
  /** The file to run, inside /tutor. */
  path: string;
  /** Every text file in /tutor, by its path inside it. */
  files: Record<string, string>;
  /** A copy of the student's text files, as they were when they asked. */
  workspace: Record<string, string>;
  /** Files too large to send, by path. */
  left_out?: string[];
};

/**
 * The kernel's files for one `run_file`: the tutor's at the top, a copy of
 * the student's under `workspace/`, nothing else. The kernel puts every
 * folder holding a `.py` file on `sys.path` and loads the packages they
 * import, so the file can import either kind by name.
 */
export const filesForRun = (run: RunFile): Map<string, Contents> => {
  const files = new Map<string, Contents>();
  for (const [path, text] of Object.entries(run.files ?? {})) files.set(path, text);
  for (const [path, text] of Object.entries(run.workspace ?? {}))
    files.set(`workspace/${path}`, text);
  return files;
};


// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { laidOut, looked, putThenDeleted } from "./scratch.harness";

declare namespace filesForRun {
  /** the tutor's files at the top, the student's under workspace/ */
  export type Laid = Table<
    typeof laidOut,
    [
      [
        args: [{ path: "check.py"; files: { "check.py": "import main"; "lib/util.py": "" }; workspace: { "main.py": "x = 1" } }],
        expected: ["check.py", "lib/util.py", "workspace/main.py"],
      ],
      /** nothing of the student's sent, nothing under workspace/ */
      [args: [{ path: "a.py"; files: { "a.py": "" }; workspace: {} }], expected: ["a.py"]],
    ]
  >;
}

declare namespace scratch {
  /** folders are whatever paths hold files under them; the top is always one */
  export type Folders = Table<
    typeof looked,
    [
      [args: [""], expected: { listed: ["check.py", "lib", "workspace"]; stat: { size: 0; directory: true } }],
      [args: ["lib"], expected: { listed: ["util.py"]; stat: { size: 0; directory: true } }],
      [args: ["workspace"], expected: { listed: ["main.py", "src"]; stat: { size: 0; directory: true } }],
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
