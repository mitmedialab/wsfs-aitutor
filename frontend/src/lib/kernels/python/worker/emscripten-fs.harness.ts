/**
 * What the tests of `emscripten-fs.ts` call: programs run by a real Pyodide, in
 * Node, over a host that is a map of files. Imported as types only.
 */
import { loadPyodide, type PyodideAPI } from "pyodide";
import { contents } from "../contents";
import { closeFiles } from "../pyodide/modules";
import { EMFS, sayFailures, type SyncFileSystem } from "./emscripten-fs";

let loading: Promise<PyodideAPI> | undefined;
let mounts = 0;

const notFound = { ok: false, status: 404, error: new Error("Not found") } as const;

/**
 * Run `lines` in a folder that holds `data.txt`, which says "old\n". What the host
 * is asked to put, in order; what the program printed, what it raised and what it
 * was told; and what the files say at the end. `refuses` is what the host answers
 * a put with, and `cantRead` what it answers the program when it asks what `data.txt` says, or how large it is. `isKnown`:
 * something else in Python had looked at that before the program began, and the host
 * refuses to have it written by one that hasn't looked itself.
 */
export const runInFiles = async (lines: string[], { refuses, cantRead, isKnown = false }: { refuses?: string; cantRead?: string; isKnown?: boolean } = {}) => {
  const pyodide = await (loading ??= loadPyodide());
  const root = `/work${++mounts}`;
  const files = new Map([["/data.txt", "old\n"]]);
  const puts: string[] = [];
  const told: string[] = [];
  const nameOf = (path: string) => path.slice(1);
  const looked = new Set<string>();
  let hasBegun = false;
  const unread = (path: string) =>
    (looked.add(path), hasBegun && cantRead !== undefined && path === "/data.txt" ? ({ ok: false, status: 500, error: new Error(cantRead) } as const) : undefined);
  const host: SyncFileSystem = {
    look: ({ path }) => (path === "" || path === "/" ? { ok: true, data: { directory: true } } : files.has(path) ? { ok: true, data: { directory: false } } : notFound),
    get: ({ path }) => unread(path) ?? (files.has(path) ? { ok: true, data: files.get(path)! } : notFound),
    stat: ({ path }) =>
      unread(path) ??
      (path === "" || path === "/"
        ? { ok: true, data: { size: 0, directory: true } }
        : files.has(path)
          ? { ok: true, data: { size: files.get(path)!.length, directory: false } }
          : notFound),
    put: ({ path, value }) => {
      const text = String(contents.fromBytes(value as Uint8Array));
      puts.push(`${nameOf(path)}: ${JSON.stringify(text)}`);
      if (isKnown && !looked.has(path)) return { ok: false, status: 500, error: new Error("not looked at") };
      if (refuses !== undefined) return { ok: false, status: 500, error: new Error(refuses) };
      files.set(path, text);
      return { ok: true, data: undefined };
    },
    delete: ({ path }) => (files.delete(path), { ok: true, data: undefined }),
    move: () => notFound,
    listDirectory: () => ({ ok: true, data: [...files.keys()].map(nameOf) }),
  };
  const mounted = new EMFS(pyodide, sayFailures(host, (reason) => told.push(reason)));
  pyodide.FS.mkdirTree(root);
  pyodide.FS.mount(mounted, {}, root);
  if (isKnown) pyodide.FS.stat(`${root}/data.txt`);
  looked.clear();
  hasBegun = true;
  const printed: string[] = [];
  pyodide.setStdout({ batched: (line) => printed.push(line) });
  const globals = pyodide.globals.get("dict")();
  let raised: string | undefined;
  try {
    pyodide.runPython([`import os; os.chdir("${root}")`, ...lines].join("\n"), { globals });
  } catch (reason) {
    raised = /^(\w+Error)/m.exec((reason as Error).message.split("\n").findLast((line) => /^\w+Error/.test(line)) ?? "")?.[1];
  }
  const whileRunning = [...puts];
  const unsaved = mounted.unsavedFiles();
  if (unsaved.length > 0) closeFiles(pyodide, unsaved);
  globals.destroy();
  return {
    puts: whileRunning,
    ...(puts.length > whileRunning.length ? { atTheEnd: puts.slice(whileRunning.length) } : {}),
    ...(printed.length > 0 ? { printed } : {}),
    ...(raised === undefined ? {} : { raised, told }),
    says: [...files].map(([path, text]) => `${nameOf(path)}: ${JSON.stringify(text)}`),
  };
};
