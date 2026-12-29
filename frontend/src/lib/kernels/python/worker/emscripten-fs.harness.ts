/**
 * What the tests of `emscripten-fs.ts` call: programs run by a real Pyodide, in
 * Node, over a host that is a map of files. Imported as types only.
 */
import { loadPyodide, type PyodideAPI } from "pyodide";
import { mergeLines } from "../../../wsfs/delta";
import { contents, type Contents } from "../contents";
import { closeFiles } from "../pyodide/modules";
import { EMFS, sayFailures, type SyncFileSystem } from "./emscripten-fs";

let loading: Promise<PyodideAPI> | undefined;
let mounts = 0;
/** The last line of a traceback, up to what was raised. */
const RAISED = /^(?:\w+\.)*(\w*(?:Error|Operation))\b/;

const notFound = { ok: false, status: 404, error: new Error("Not found") } as const;

/**
 * Run `lines` in a folder that holds `data.txt`, which says "old\n". What the host
 * is asked to put, move and delete, in order; what the program printed, what it raised
 * and what it was told; and what the files say at the end. The host refuses to have a
 * file written, or deleted, by whoever goes by something else than it says, and written
 * by whoever goes by none. `isOpen`: somebody has the files open in a tab, and what is
 * written is merged, as the page does it. The program can have a
 * classmate save `data.txt` meanwhile, or delete it: `classmate("text")`, `classmate(None)`. `refuses` is what the host
 * answers a put with, and `cantRead` what it answers the program when it asks what
 * `data.txt` says, or how large it is. `isKnown`: something else in Python had looked at
 * that before the program began. `before`: another program that ran first.
 */
export const runInFiles = async (lines: string[], { refuses, cantRead, isKnown = false, isOpen = false, before }: { refuses?: string; cantRead?: string; isKnown?: boolean; isOpen?: boolean; before?: string[] } = {}) => {
  const pyodide = await (loading ??= loadPyodide());
  const root = `/work${++mounts}`;
  const show = (said: Contents) => (typeof said === "string" ? JSON.stringify(said) : `${said.length} bytes`);
  const files = new Map<string, Contents>([["/data.txt", "old\n"]]);
  const puts: string[] = [];
  const told: string[] = [];
  const nameOf = (path: string) => path.slice(1);
  let hasBegun = false;
  const fail = (reason: string) => ({ ok: false, status: 500, error: new Error(reason) }) as const;
  const unread = (path: string) => (hasBegun && cantRead !== undefined && path === "/data.txt" ? fail(cantRead) : undefined);
  const isRoot = (path: string) => path === "" || path === "/";
  const host: SyncFileSystem = {
    look: ({ path }) => (isRoot(path) ? { ok: true, data: { directory: true } } : files.has(path) ? { ok: true, data: { directory: false } } : notFound),
    get: ({ path }) => unread(path) ?? (files.has(path) ? { ok: true, data: files.get(path)! } : notFound),
    stat: ({ path }) =>
      unread(path) ??
      (isRoot(path) ? { ok: true, data: { size: 0, directory: true } } : files.has(path) ? { ok: true, data: { size: contents.byteLength(files.get(path)!), directory: false } } : notFound),
    put: ({ path, value, madeFrom }) => {
      const said = contents.fromBytes(value as Uint8Array);
      puts.push(`${nameOf(path)}: ${show(said)}`);
      if (refuses !== undefined) return fail(refuses);
      const now = files.get(path);
      if (isOpen && now !== undefined && madeFrom !== null) files.set(path, mergeLines(String(madeFrom instanceof Uint8Array ? contents.fromBytes(madeFrom) : madeFrom), String(said), String(now)));
      else if (now !== undefined && (madeFrom === null || !contents.equal(now, madeFrom))) return fail("somebody else had changed it");
      else files.set(path, said);
      return { ok: true, data: undefined };
    },
    delete: ({ path, madeFrom }) => {
      puts.push(`delete ${nameOf(path)}`);
      if (madeFrom !== undefined && files.has(path) && !contents.equal(files.get(path)!, madeFrom)) return fail("somebody else had changed it");
      files.delete(path);
      return { ok: true, data: undefined };
    },
    move: ({ path, newPath }) => {
      puts.push(`move ${nameOf(path)} to ${nameOf(newPath)}`);
      if (files.has(newPath)) return fail("that name is taken");
      files.set(newPath, files.get(path)!);
      files.delete(path);
      return { ok: true, data: undefined };
    },
    listDirectory: () => ({ ok: true, data: [...files.keys()].map(nameOf) }),
  };
  const mounted = new EMFS(pyodide, sayFailures(host, (reason) => told.push(reason)));
  pyodide.FS.mkdirTree(root);
  pyodide.FS.mount(mounted, {}, root);
  if (isKnown) pyodide.FS.stat(`${root}/data.txt`);
  hasBegun = true;
  const printed: string[] = [];
  pyodide.setStdout({ batched: (line) => printed.push(line) });
  const globals = pyodide.globals.get("dict")();
  globals.set("classmate", (text?: string) => void (text === undefined ? files.delete("/data.txt") : files.set("/data.txt", text)));
  let raised: string | undefined;
  const run = (program: string[]) => pyodide.runPython([`import os; os.chdir("${root}")`, ...program].join("\n"), { globals });
  if (before !== undefined) run(before);
  mounted.beginProgram();
  try {
    run(lines);
  } catch (reason) {
    raised = (reason as Error).message.split("\n").findLast((line) => RAISED.test(line))?.match(RAISED)?.[1];
  }
  const whileRunning = [...puts];
  const leftOpen = mounted.openToWrite();
  if (leftOpen.length > 0) closeFiles(pyodide, leftOpen);
  const said = {
    puts: whileRunning,
    ...(puts.length > whileRunning.length ? { atTheEnd: puts.slice(whileRunning.length) } : {}),
    ...(printed.length > 0 ? { printed: [...printed] } : {}),
    ...(raised === undefined ? {} : { raised, told: [...told] }),
    says: [...files].map(([path, said]) => `${nameOf(path)}: ${show(said)}`),
  };
  // Python goes on after a program, and so do its globals: what only their end would close is not saved.
  globals.destroy();
  return said;
};
