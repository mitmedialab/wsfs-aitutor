/// <reference types="emscripten" />

// see
// https://github.com/jvilk/BrowserFS/blob/master/src/generic/emscripten_fs.ts
// https://github.com/emscripten-core/emscripten/blob/main/src/library_nodefs.js
// https://github.com/emscripten-core/emscripten/blob/main/src/library_memfs.js
// https://github.com/emscripten-core/emscripten/blob/main/src/library_workerfs.js
// https://github.com/curiousdannii/emglken/blob/master/src/emglkenfs.js

import type { PyodideAPI } from "pyodide";
import type { SyncResult } from "../utils";
import { InterruptedError } from "./channel";
import { contents, resizeBytes, type Contents } from "../contents";

/** What is known about a path without reading its contents. */
export type Entry = {
  size: number;
  directory: boolean;
};

/**
 * What Python's filesystem calls turn into.
 *
 * An open file is held whole in the worker and written back with a single
 * `put` when it is closed, so `get` and `put` are called once per open file
 * rather than once per read or write. That goes for the emptying in
 * `open(path, "w")` too, and for `truncate`: the host is not told of a file that the
 * program is about to fill. Python's `flush()` does not reach the
 * host (`os.fsync` does), and a run that is terminated mid-write never gets to `put` at all.
 */
export interface SyncFileSystem {
  /**
   * Get a file or directory at a given path.
   * @returns The contents of the file. `null` corresponds to a directory
   */
  get(opts: { path: string }): SyncResult<Contents | null>;

  /**
   * Whether there is anything at a path, and whether that is a directory. Python asks
   * this of every name in a folder that it lists, as it does to import anything. So
   * NOTHING THAT A FILE SAYS MAY BE NEEDED FOR IT: one file that can't be read would
   * otherwise keep a program from all the others.
   */
  look(opts: { path: string }): SyncResult<Pick<Entry, "directory">>;

  /**
   * Describe a file or directory without transferring its contents.
   */
  stat(opts: { path: string }): SyncResult<Entry>;

  /**
   * Creates or replaces a file or directory at a given path.
   * @param opts.value The contents of the file. `null` corresponds to a directory
   * @param opts.madeFrom What `get` had answered, or what was put last, and `value` was made from: `null` if there was no file
   */
  put(opts: { path: string; value: Contents | null; madeFrom: Contents | null }): SyncResult<undefined>;

  /**
   * Deletes a file or directory at a given path
   * @param opts.madeFrom What the program last read or wrote there, if it is a file and it did
   */
  delete(opts: { path: string; madeFrom?: Contents }): SyncResult<undefined>;

  /**
   * Move a file or directory to a new path. Can be used for renaming
   */
  move(opts: { path: string; newPath: string }): SyncResult<undefined>;

  /**
   * List the files in a directory
   */
  listDirectory(opts: { path: string }): SyncResult<string[]>;
}

export const fileSystemMethods = [
  "get",
  "look",
  "stat",
  "put",
  "delete",
  "move",
  "listDirectory",
] as const satisfies readonly (keyof SyncFileSystem)[];

const fail = (reason: unknown): SyncResult<never> => ({
  ok: false,
  status: 500,
  error: reason instanceof Error ? reason : new Error(String(reason)),
});

/**
 * A filesystem whose calls may throw becomes one that always answers, so a
 * broken host reaches Python as a failed operation rather than as a crash.
 */
export const catchFailures = (fs: SyncFileSystem): SyncFileSystem =>
  Object.fromEntries(
    fileSystemMethods.map((method) => [
      method,
      (opts: any) => {
        try {
          return (fs[method] as any)(opts);
        } catch (reason) {
          return fail(reason);
        }
      },
    ]),
  ) as unknown as SyncFileSystem;

const NOT_FOUND = 404;

/** The size of a file that is there and can't be read. Not 0: a program takes an empty file for one that it may begin. */
const UNKNOWN_SIZE = -1;

/**
 * Have `say` told why the host refused a change, or couldn't read a file. Python is
 * told that an operation failed by a number, which has no room for a reason. That
 * there is no such file is no failure, and the number says it.
 */
export const sayFailures = (fs: SyncFileSystem, say: (reason: string) => void): SyncFileSystem =>
  Object.fromEntries(
    fileSystemMethods.map((method) => [
      method,
      (opts: any) => {
        const result = (fs[method] as any)(opts) as SyncResult<unknown>;
        if (!result.ok && result.status !== NOT_FOUND && !(result.error instanceof InterruptedError)) say(result.error.message);
        return result;
      },
    ]),
  ) as unknown as SyncFileSystem;

/**
 * What the host answered, or the error that Python raises. ONLY A 404 SAYS THAT THERE IS
 * NO SUCH FILE. Whatever else keeps one from being read is an I/O error (`otherwise`):
 * a program that asks whether its file is there, and hears "no" since the network is
 * down, begins it anew, over the one that is there.
 */
const convertSyncResult = <T, E>(
  FS: PyodideAPI["FS"],
  ERRNO_CODES: PyodideAPI["ERRNO_CODES"],
  result: SyncResult<T, E>,
  otherwise: "EIO" | "EPERM",
): T => {
  if (result.ok) return result.data;
  else {
    const error =
      result.status === NOT_FOUND
        ? new FS.ErrnoError(ERRNO_CODES["ENOENT"])
        : result.status === 400
          ? new FS.ErrnoError(ERRNO_CODES["EINVAL"])
          : new FS.ErrnoError(ERRNO_CODES[otherwise]);

    error.cause = result.error;

    throw error;
  }
};

type Opts = {
  root?: string;
};

const realPath = (node: FS.FSNode, fileName?: string) => {
  const parts = [];
  while (node.parent !== node) {
    parts.push(node.name);
    node = node.parent;
  }
  parts.push((node.mount.opts as Opts).root);
  parts.reverse();
  if (fileName !== undefined && fileName !== null) {
    parts.push(fileName);
  }
  return parts.join("/");
};

type AdvancedEmscriptenFS = {
  createNode(
    parent: FS.FSNode | null,
    name: string,
    mode: number,
    dev?: number,
  ): FS.FSNode;
  lookupNode(parent: FS.FSNode, name: string): FS.FSNode;
  hashRemoveNode(node: FS.FSNode): void;
};

/** What Emscripten calls as well, and its types leave out. */
type MoreStreamOps = {
  /** What `getattr` and `setattr` of `NodeOps` are, by a descriptor: `os.fstat`, `file.truncate()`. */
  getattr(stream: FS.FSStream): FS.Stats;
  setattr(stream: FS.FSStream, attr: Partial<FS.Stats>): void;
  /** `stream` was made as a second descriptor of one that is open. */
  dup(stream: FS.FSStream): void;
  fsync(stream: FS.FSStream): number;
};

const DIR_MODE = 16895; // 040777
const FILE_MODE = 33206; // 100666
const O_CREAT = 64;
const SEEK_CUR = 1;
const SEEK_END = 2;

const methods = (
  {
    FS,
    ERRNO_CODES,
  }: Pick<PyodideAPI, "FS" | "ERRNO_CODES"> & { FS: AdvancedEmscriptenFS },
  custom: SyncFileSystem,
  log: boolean = false,
) => {
  let createNode: AdvancedEmscriptenFS["createNode"];

  const dev = 1; // dummy device number
  const rdev = 1; // dummy device number

  /** Of a question, and of a change, which the host can refuse. */
  const answered = <T, E>(result: SyncResult<T, E>) => convertSyncResult(FS, ERRNO_CODES, result, "EIO");
  const changed = <T, E>(result: SyncResult<T, E>) => convertSyncResult(FS, ERRNO_CODES, result, "EPERM");

  const logCall = (name: string, ...args: any[]) => {
    if (log) console.log(`[emscripten-fs] ${name}`, args);
  };

  type CustomNode = FS.FSNode & {
    timestamp?: number;
    /** Deleted, or another file has its name by now. Whoever has it open still may go on, and the host hears nothing of it. */
    isGone?: boolean;
  };

  /**
   * WHAT THE PROGRAM HOLDS OF A FILE THAT IT HAS OPEN: all of it, as bytes. Reads, writes
   * and `truncate` are of this and never touch the host, which only opening it and
   * closing it do. `madeFrom` is what the host said the file was, and goes back with
   * what is put (`null`: there was none). Only here is it known: read once more, the
   * file may say something else, and that was not what these bytes were made from.
   *
   * SHARED BY ALL WHO OPENED THE SAME, as one file is on a disk: two that add to it
   * don't undo each other, and a file that is read while it is written says what was
   * written. Whoever opened it after somebody else had changed it has another, unless
   * the program has written in this one: then it sees its own file.
   */
  type Held = { bytes: Uint8Array; madeFrom: Contents | null; isDirty: boolean };
  type CustomStream = FS.FSStream & { held?: Held };

  const openStreams = new Set<CustomStream>();

  /**
   * WHAT THE PROGRAM LAST READ OR WROTE OF EACH FILE IN THIS RUN. It has one job, and
   * `Held` can't do it: `text = open(p).read()`, and later `open(p, "w").write(text + row)`.
   * The second `open` hands the program nothing of the file, so what the host says by then
   * is not what the program goes by. Taken for that, it has a line that a classmate saved
   * in between deleted, and nobody told. So WHATEVER REPLACES OR REMOVES A FILE WITHOUT
   * READING IT (`"w"`, `os.truncate`, `os.replace` over it, `os.remove`) is made from
   * this. If there is none, the program never knew the file, and replaces what is there.
   *
   * To open a file so that it is loaded is to read it. To ask for its size, or whether it
   * is there, or to list its folder, is not; nor is what the kernel reads for itself.
   */
  let lastKnown = new WeakMap<FS.FSNode, Contents>();
  let isKernelReading = false;
  const know = (node: FS.FSNode, said: Contents) => {
    if (!isKernelReading) lastKnown.set(node, said);
  };

  const heldOf = (stream: FS.FSStream): Held => {
    const { held } = stream as CustomStream;
    if (held === undefined) throw new FS.ErrnoError(ERRNO_CODES["EPERM"]);
    return held;
  };

  /**
   * What the program holds of `node`, or what it holds from now on. `isMaking`: there
   * needn't be such a file. `isDiscarding`: the program isn't handed what it says, so
   * what it holds is what it last knew.
   */
  const hold = (node: FS.FSNode, { isMaking = false, isDiscarding = false } = {}): Held => {
    const held = heldNow(node);
    const unsaved = held.findLast((one) => one.isDirty);
    if (unsaved !== undefined) return unsaved;
    const result = custom.get({ path: realPath(node) });
    if (!result.ok && result.status === NOT_FOUND && isMaking) return { bytes: new Uint8Array(), madeFrom: null, isDirty: true };
    const said = answered(result);
    if (said === null) throw new FS.ErrnoError(ERRNO_CODES["EISDIR"]);
    const madeFrom = (isDiscarding ? lastKnown.get(node) : undefined) ?? said;
    know(node, madeFrom);
    // A copy, since bytes are written in place.
    return held.find((one) => one.madeFrom !== null && contents.equal(one.madeFrom, madeFrom)) ?? { bytes: contents.toBytes(madeFrom).slice(), madeFrom, isDirty: false };
  };
  const heldNow = (node: FS.FSNode) => [...openStreams].flatMap((one) => (one.object === node && one.held ? one.held : []));

  const resize = (held: Held, size: number) => {
    if (size === held.bytes.length) return;
    held.bytes = resizeBytes(held.bytes, size);
    held.isDirty = true;
  };

  /**
   * Have the host store what is held, if it hasn't. What it refuses it is not asked
   * again: the program hears of it, and whoever has the file open still goes on.
   */
  const save = (node: CustomNode, held: Held) => {
    if (!held.isDirty) return;
    held.isDirty = false;
    if (node.isGone) return;
    const value = held.bytes.slice();
    changed(custom.put({ path: realPath(node), value, madeFrom: held.madeFrom }));
    held.madeFrom = value;
    know(node, value);
  };

  /**
   * Emscripten empties a file (`setattr`) and then opens it, for one
   * `open(path, "w")`. `emptied` is the file between the two.
   */
  let isOpening = false;
  let emptied: CustomNode | undefined;
  const open = FS.open.bind(FS);
  FS.open = (...args: Parameters<typeof open>) => {
    isOpening = true;
    try {
      return open(...args);
    } finally {
      isOpening = false;
      emptied = undefined;
    }
  };

  const isCustomNode = (node: FS.FSNode): node is CustomNode =>
    (node as CustomNode).timestamp !== undefined;

  const modeOf = (entry: Pick<Entry, "directory">) => (entry.directory ? DIR_MODE : FILE_MODE);

  /**
   * An open file is only written back when it is closed, so what the program holds
   * is more current than what the host would report. `os.path.exists` asks for the size
   * as well, so one that can't be had is no error.
   */
  const sizeOf = (node: FS.FSNode) => {
    const unsaved = heldNow(node).findLast((one) => one.isDirty);
    if (unsaved !== undefined) return unsaved.bytes.length;
    const result = custom.stat({ path: realPath(node) });
    const isUnknown = !result.ok && result.status !== NOT_FOUND && !(result.error instanceof InterruptedError);
    return isUnknown ? UNKNOWN_SIZE : answered(result).size;
  };

  const describe = (node: FS.FSNode, size: number): FS.Stats => {
    const { id: ino, mode, rdev } = node;
    const time = new Date(isCustomNode(node) ? node.timestamp! : Date.now());
    return {
      dev,
      rdev,
      ino,
      mode,
      nlink: 1,
      uid: 0,
      gid: 0,
      size,
      atime: time,
      mtime: time,
      ctime: time,
      blksize: 4096,
      blocks: 0,
    };
  };

  /** `os.truncate(path, size)`. If the program is writing the file, it is part of that, and is stored with it. */
  const truncate = (node: FS.FSNode, size: number) => {
    if (!FS.isFile(node.mode)) throw new FS.ErrnoError(ERRNO_CODES["EINVAL"]);
    const held = hold(node, { isDiscarding: true });
    const isBeingWritten = held.isDirty;
    resize(held, size);
    if (!isBeingWritten) save(node, held);
  };

  /** The file at a path, if the host has one there. */
  const fileAt = (parent: FS.FSNode, name: string): CustomNode | undefined => {
    const looked = custom.look({ path: realPath(parent, name) });
    if (!looked.ok && looked.status === NOT_FOUND) return undefined;
    return answered(looked).directory ? undefined : FS.lookupNode(parent, name);
  };

  const nodeOps: FS.NodeOps = {
    getattr: (node) => {
      logCall("nodeOps.getattr", { node: node.name, id: node.id });
      return describe(node, FS.isFile(node.mode) ? sizeOf(node) : 0);
    },

    setattr: (node, attr) => {
      logCall("nodeOps.setattr", { node: node.name, attr });
      if (!attr) return;
      if (attr.mode !== undefined) node.mode = attr.mode;
      if (attr.size === 0 && isOpening && FS.isFile(node.mode)) emptied = node;
      else if (attr.size !== undefined) truncate(node, attr.size);
      if (attr.timestamp !== undefined)
        (node as CustomNode).timestamp = attr.timestamp;
    },

    lookup: (parent, name) => {
      logCall("nodeOps.lookup", { parent: parent.name, name });
      const path = realPath(parent, name);
      const entry = answered(custom.look({ path }));
      return createNode!(parent, name, modeOf(entry), rdev);
    },

    mknod: (parent, name, mode, dev) => {
      logCall("nodeOps.mknod", { parent: parent.name, name, mode, dev });
      const node = createNode!(parent, name, mode, dev as number);
      const path = realPath(node);
      changed(
        custom.put({
          path,
          value: FS.isDir(node.mode) ? null : new Uint8Array(),
          madeFrom: null,
        }),
      );
      return node;
    },

    rename: (oldNode, newDir, newName) => {
      logCall("nodeOps.rename", {
        oldNode: oldNode.name,
        newDir: newDir.name,
        newName,
      });
      const path = realPath(oldNode);
      const newPath = realPath(newDir, newName);
      const replaced = FS.isFile(oldNode.mode) ? fileAt(newDir, newName) : undefined;
      if (replaced === undefined) changed(custom.move({ path, newPath }));
      else {
        // The host moves nothing over a file. The one there has a history, which goes on: it says what this one did.
        const held = hold(oldNode);
        const { madeFrom: source } = held;
        const { madeFrom } = hold(replaced, { isDiscarding: true });
        const value = held.bytes.slice();
        changed(custom.put({ path: newPath, value, madeFrom }));
        replaced.isGone = true;
        FS.hashRemoveNode(replaced);
        Object.assign(held, { madeFrom: value, isDirty: false });
        know(oldNode, value);
        changed(custom.delete({ path, madeFrom: source ?? undefined }));
      }
      oldNode.name = newName;
    },

    unlink: (parent, name) => {
      logCall("nodeOps.unlink", { parent: parent.name, name });
      const path = realPath(parent, name);
      const node: CustomNode = FS.lookupNode(parent, name);
      changed(custom.delete({ path, madeFrom: lastKnown.get(node) }));
      node.isGone = true;
    },

    rmdir: (parent, name) => {
      logCall("nodeOps.rmdir", { parent: parent.name, name });
      const path = realPath(parent, name);
      changed(custom.delete({ path }));
    },

    readdir: (node) => {
      logCall("nodeOps.readdir", { node: node.name });
      const path = realPath(node);
      let result = answered(custom.listDirectory({ path }));
      if (!result.includes(".")) result.push(".");
      if (!result.includes("..")) result.push("..");
      return result;
    },

    symlink: (parent, newName, oldPath) => {
      logCall("nodeOps.symlink", { parent: parent.name, newName, oldPath });
      throw new FS.ErrnoError(ERRNO_CODES["EPERM"]);
    },

    readlink: (node) => {
      logCall("nodeOps.readlink", { node: node.name });
      throw new FS.ErrnoError(ERRNO_CODES["EPERM"]);
    },
  };

  const streamOps: FS.StreamOps & MoreStreamOps = {
    open: (stream) => {
      const node: CustomNode = stream.object;
      logCall("streamOps.open", { path: realPath(node), flags: stream.flags });
      if (!FS.isFile(node.mode)) return;
      // Emptying it, too, is a change of what it said: one that can't be read can't be emptied.
      const held = hold(node, { isMaking: (stream.flags & O_CREAT) !== 0, isDiscarding: emptied === node });
      if (emptied === node) resize(held, 0);
      openStreams.add(Object.assign(stream as CustomStream, { held }));
    },

    dup: (stream) => void openStreams.add(stream),

    close: (stream) => {
      const node: CustomNode = stream.object;
      logCall("streamOps.close", { path: realPath(node) });
      const { held } = stream as CustomStream;
      openStreams.delete(stream);
      (stream as CustomStream).held = undefined;
      if (held !== undefined && stream.isWrite) save(node, held);
    },

    fsync: (stream) => {
      logCall("streamOps.fsync", { path: realPath(stream.object) });
      if (FS.isFile(stream.object.mode) && stream.isWrite) save(stream.object, heldOf(stream));
      return 0;
    },

    getattr: (stream) => describe(stream.object, FS.isFile(stream.object.mode) ? heldOf(stream).bytes.length : 0),

    setattr: (stream, attr) => {
      logCall("streamOps.setattr", { attr });
      const { size, ...others } = attr;
      if (size !== undefined) resize(heldOf(stream), size);
      nodeOps.setattr(stream.object, others as FS.Stats);
    },

    read: (stream, buffer, offset, length, position) => {
      logCall("streamOps.read", { offset, length, position });
      if (length <= 0) return 0;
      const { bytes } = heldOf(stream);
      const size = Math.min(bytes.length - position, length);
      if (size <= 0) return 0;
      buffer.set(bytes.subarray(position, position + size), offset);
      return size;
    },

    write: (stream, buffer, offset, length, position) => {
      logCall("streamOps.write", { offset, length, position });
      if (length <= 0) return 0;
      const held = heldOf(stream);
      if (position + length > held.bytes.length) resize(held, position + length);
      held.bytes.set(buffer.subarray(offset, offset + length), position);
      held.isDirty = true;
      (stream.object as CustomNode).timestamp = Date.now();
      return length;
    },

    llseek: (stream, offset, whence) => {
      logCall("streamOps.llseek", { offset, whence });
      const position = offset + seekOrigin(stream, whence);
      if (position < 0) throw new FS.ErrnoError(ERRNO_CODES["EINVAL"]);
      return position;
    },
  };

  const seekOrigin = (stream: FS.FSStream, whence: number) => {
    if (whence === SEEK_CUR) return stream.position;
    if (whence === SEEK_END && FS.isFile(stream.object.mode))
      return heldOf(stream).bytes.length;
    return 0;
  };

  type CreatedNode = FS.FSNode & {
    node_ops: FS.NodeOps;
    stream_ops: FS.StreamOps;
  };

  createNode = (
    parent: FS.FSNode | null,
    name: string,
    mode: number,
    dev?: any,
  ) => {
    if (!FS.isDir(mode) && !FS.isFile(mode)) {
      console.error("createNode: Invalid mode", mode);
      throw new FS.ErrnoError(ERRNO_CODES["EINVAL"]);
    }
    const node = FS.createNode(parent, name, mode, dev) as CreatedNode;
    node.node_ops = nodeOps;
    node.stream_ops = streamOps;
    return node;
  };

  return {
    nodeOps,
    streamOps,
    createNode,
    openToWrite: () => [...openStreams].flatMap((one) => (one.isWrite ? (one.fd ?? []) : [])),
    beginProgram: () => void (lastKnown = new WeakMap()),
    setKernelReading: (isReading: boolean) => void (isKernelReading = isReading),
  };
};

export class EMFS implements Emscripten.FileSystemType {
  readonly methods: ReturnType<typeof methods>;
  readonly FS: PyodideAPI["FS"];

  constructor(
    pyodide: PyodideAPI,
    custom: SyncFileSystem,
    log: boolean = false,
  ) {
    this.FS = pyodide.FS;
    this.methods = methods(
      pyodide as PyodideAPI & { FS: AdvancedEmscriptenFS },
      custom,
      log,
    );
  }

  /** The descriptors of files that are open to be written. Python may hold more of them than has come here. */
  openToWrite(): number[] {
    return this.methods.openToWrite();
  }

  /** Another program runs from here on. It knows nothing of the files, whatever the last one had read. */
  beginProgram() {
    this.methods.beginProgram();
  }

  /** Until it is told otherwise, what is read is read by the kernel, for itself: no program knows it by that. */
  setKernelReading(isReading: boolean) {
    this.methods.setKernelReading(isReading);
  }

  mount(_: FS.Mount) {
    return this.methods.createNode(null, "/", DIR_MODE);
  }

  syncfs(
    mount: FS.Mount,
    populate: () => unknown,
    finish: (err?: number | null) => unknown,
  ): void {
    console.warn("EMFS syncfs called, but not implemented.");
    return;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type.
import type { Expect, Invoke, Table } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { runInFiles } from "./emscripten-fs.harness";

declare namespace EMFS {
  /**
   * The host hears of a file once, when the program closes it, and never of the
   * emptying in `open(..., "w")` by itself: that was a save of its own, which could
   * be made when the one with the text wasn't. A file opened so and not written to
   * is empty; one that is opened a second time meanwhile reads as empty; and one
   * that a program never closed is written when it ends.
   */
  export type Puts = Table<
    typeof runInFiles,
    [
      [args: [['with open("data.txt", "w") as f: f.write("a\\nb\\n")']], expected: { puts: ['data.txt: "a\\nb\\n"']; says: ['data.txt: "a\\nb\\n"'] }],
      [args: [['open("data.txt", "w").close()']], expected: { puts: ['data.txt: ""']; says: ['data.txt: ""'] }],
      [
        args: [['f = open("data.txt", "w")', 'f.write("new")', 'print([open("data.txt").read(), os.path.getsize("data.txt")])', "f.close()"]],
        expected: { puts: ['data.txt: "new"']; printed: ["['', 0]"]; says: ['data.txt: "new"'] },
      ],
      [args: [['f = open("data.txt", "w")', 'f.write("left open")']], expected: { puts: []; atTheEnd: ['data.txt: "left open"']; says: ['data.txt: "left open"'] }],
      [
        args: [['import csv', 'rows = csv.writer(open("data.txt", "w"))', 'rows.writerow([1, 2])']],
        expected: { puts: []; atTheEnd: ['data.txt: "1,2\\r\\n"']; says: ['data.txt: "1,2\\r\\n"'] },
      ],
      [args: [['f = open("data.txt", "w")']], expected: { puts: []; atTheEnd: ['data.txt: ""']; says: ['data.txt: ""'] }],
      [args: [['with open("data.txt", "a") as f: f.write("more\\n")']], expected: { puts: ['data.txt: "old\\nmore\\n"']; says: ['data.txt: "old\\nmore\\n"'] }],
      [args: [['os.truncate("data.txt", 0)']], expected: { puts: ['data.txt: ""']; says: ['data.txt: ""'] }],
      [args: [['with open("data.txt", "w") as f: f.write("one")', 'print(open("data.txt").read())']], expected: { puts: ['data.txt: "one"']; printed: ["one"]; says: ['data.txt: "one"'] }],
      [args: [['print(open("data.txt").read())']], expected: { puts: []; printed: ["old", ""]; says: ['data.txt: "old\\n"'] }],
      /** The host is handed what the file said to a program that empties it, though Python had seen it long before. */
      [args: [['with open("data.txt", "w") as f: f.write("n")'], { isKnown: true }], expected: { puts: ['data.txt: "n"']; says: ['data.txt: "n"'] }],
      [args: [['with open("new.txt", "w") as f: f.write("n")']], expected: { puts: ['new.txt: ""', 'new.txt: "n"']; says: ['data.txt: "old\\n"', 'new.txt: "n"'] }],
    ]
  >;

  /** A write that the host refuses raises in the program, and the reason, which Python has no room for, is told apart. */
  export type Refused = Expect<
    Invoke<typeof runInFiles, [['with open("data.txt", "w") as f: f.write("mine")'], { refuses: "data.txt was not saved" }]>,
    "=",
    { puts: ['data.txt: "mine"']; raised: "PermissionError"; told: ["data.txt was not saved"]; says: ['data.txt: "old\\n"'] }
  >;

  /**
   * A file that can't be read is not taken for one that isn't there: it raises, the
   * reason is told, and nothing is put in its place.
   */
  export type Unreadable = Table<
    typeof runInFiles,
    [
      [args: [['open("data.txt")'], { cantRead: "data.txt can't be read" }], expected: { raised: "OSError"; puts: []; told: ["data.txt can't be read"]; says: ['data.txt: "old\\n"'] }],
      [args: [['with open("data.txt", "a") as f: f.write("more\\n")'], { cantRead: "data.txt can't be read" }], expected: { raised: "OSError"; puts: []; told: ["data.txt can't be read"]; says: ['data.txt: "old\\n"'] }],
      [args: [['with open("data.txt", "w") as f: f.write("starter\\n")'], { cantRead: "data.txt can't be read" }], expected: { raised: "OSError"; puts: []; told: ["data.txt can't be read"]; says: ['data.txt: "old\\n"'] }],
      [args: [['with open("data.txt", "w") as f: f.write("starter\\n")'], { cantRead: "data.txt can't be read"; isKnown: true }], expected: { raised: "OSError"; puts: []; told: ["data.txt can't be read"]; says: ['data.txt: "old\\n"'] }],
/** it is there, and is said to be */
      [args: [['if not os.path.exists("data.txt"): open("data.txt", "w").write("starter\\n")', 'print(os.path.isfile("data.txt"), os.path.getsize("data.txt"))'], { cantRead: "data.txt can't be read" }], expected: { puts: []; printed: ["True -1"]; says: ['data.txt: "old\\n"'] }],
      /** and nothing else in its folder is any harder to find */
      [args: [['print(sorted(os.listdir()), [one.is_file() for one in os.scandir()])'], { cantRead: "data.txt can't be read" }], expected: { puts: []; printed: ["['data.txt'] [True]"]; says: ['data.txt: "old\\n"'] }],
      [
        args: [['import sys; sys.path.insert(0, os.getcwd())', 'try: import colorsys; print(colorsys.__name__)', 'finally: sys.path.pop(0)'], { cantRead: "data.txt can't be read" }],
        expected: { puts: []; printed: ["colorsys"]; says: ['data.txt: "old\\n"'] },
      ],
      [args: [['open("none.txt")'], { cantRead: "data.txt can't be read" }], expected: { raised: "FileNotFoundError"; puts: []; told: []; says: ['data.txt: "old\\n"'] }],
    ]
  >;

  /**
   * WHAT AN OPEN FILE IS TO PYTHON, IT IS HERE: one file, however often it is open, that
   * the host hears of when it is closed. The host judges what is put by what the
   * program had read as it opened THAT, whatever it read since.
   */
  export type OnOneFile = Table<
    typeof runInFiles,
    [
      /** a classmate saves it while it is open: to read it again changes nothing of what is held */
      [args: [['log = open("data.txt", "a")', 'classmate("old\\nCLASSMATE\\n")', 'print(open("data.txt").read())', 'log.write("row\\n")', 'log.close()']], expected: { raised: "PermissionError"; puts: ['data.txt: "old\\nrow\\n"']; printed: ["old", "CLASSMATE", ""]; told: ["somebody else had changed it"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['log = open("data.txt", "w")', 'classmate("old\\nCLASSMATE\\n")', 'print(os.path.getsize("data.txt"))', 'log.write("row\\n")', 'log.close()']], expected: { raised: "PermissionError"; puts: ['data.txt: "row\\n"']; printed: ["0"]; told: ["somebody else had changed it"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['log = open("data.txt", "a"); log.write("row\\n"); log.flush()', 'classmate("old\\nCLASSMATE\\n")', 'print(open("data.txt").read())', 'log.close()']], expected: { raised: "PermissionError"; puts: ['data.txt: "old\\nrow\\n"']; printed: ["old", "row", ""]; told: ["somebody else had changed it"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['f = open("data.txt", "r+"); f.read()', 'classmate("old\\nCLASSMATE\\n")', 'f.truncate(0); f.close()']], expected: { raised: "PermissionError"; puts: ['data.txt: ""']; told: ["somebody else had changed it"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['log = open("data.txt", "a")', 'classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "a") as f: f.write("row\\n")', 'log.close()']], expected: { puts: ['data.txt: "old\\nCLASSMATE\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\nrow\\n"'] }],
      [args: [['log = open("data.txt", "a")', 'classmate(None)', 'log.write("row\\n")', 'log.close()']], expected: { puts: ['data.txt: "old\\nrow\\n"']; says: ['data.txt: "old\\nrow\\n"'] }],
      [args: [['open("data.txt").close(); classmate(None)', 'with open("data.txt", "a") as f: f.write("row\\n")']], expected: { puts: ['data.txt: "row\\n"']; says: ['data.txt: "row\\n"'] }],
      [args: [['open("data.txt").close(); classmate(None)', 'with open("data.txt", "w") as f: f.write("row\\n")']], expected: { puts: ['data.txt: "row\\n"']; says: ['data.txt: "row\\n"'] }],
      /** two that have it open, and what is written and flushed is there to be read */
      [args: [['a = open("data.txt", "a"); b = open("data.txt", "a")', 'a.write("a\\n"); a.close()', 'b.write("b\\n"); b.close()']], expected: { puts: ['data.txt: "old\\na\\n"', 'data.txt: "old\\na\\nb\\n"']; says: ['data.txt: "old\\na\\nb\\n"'] }],
      [args: [['f = open("data.txt", "a"); f.write("row 1\\n"); f.flush()', 'print(open("data.txt").read(), os.path.getsize("data.txt"))', 'f.write("row 2\\n"); f.close()']], expected: { puts: ['data.txt: "old\\nrow 1\\nrow 2\\n"']; printed: ["old", "row 1", " 10"]; says: ['data.txt: "old\\nrow 1\\nrow 2\\n"'] }],
      [args: [['f = open("data.txt", "a"); n = os.dup(f.fileno())', 'os.write(n, b"by dup\\n"); f.write("by f\\n"); f.close()', 'os.write(n, b"again\\n"); print(open("data.txt").read()); os.close(n)']], expected: { printed: ["old", "by dup", "by f", "again", ""]; puts: ['data.txt: "old\\nby dup\\nby f\\n"', 'data.txt: "old\\nby dup\\nby f\\nagain\\n"']; says: ['data.txt: "old\\nby dup\\nby f\\nagain\\n"'] }],
      /** to cut it is to write it */
      [args: [['f = open("data.txt", "r+")', 'f.read(); f.seek(0); f.write("1\\n"); f.truncate()', 'f.close()']], expected: { puts: ['data.txt: "1\\n"']; says: ['data.txt: "1\\n"'] }],
      [args: [['open("data.txt", "w").write("[1, 2, 3]")', 'import json', 'with open("data.txt", "r+") as f: rows = json.load(f); f.seek(0); json.dump(rows[:1], f); f.truncate()']], expected: { puts: ['data.txt: "[1, 2, 3]"', 'data.txt: "[1]"']; says: ['data.txt: "[1]"'] }],
      [args: [['f = open("data.txt", "r+"); f.truncate(1)', 'print(os.fstat(f.fileno()).st_size, os.path.getsize("data.txt"), f.seek(0, 2))', 'f.close()']], expected: { puts: ['data.txt: "o"']; printed: ["1 1 1"]; says: ['data.txt: "o"'] }],
      [args: [['with open("data.txt", "r+") as f: f.truncate(6)']], expected: { puts: ["data.txt: 6 bytes"]; says: ["data.txt: 6 bytes"] }],
      [args: [['open("data.txt").truncate(1)']], expected: { raised: "UnsupportedOperation"; puts: []; told: []; says: ['data.txt: "old\\n"'] }],
      [args: [['os.truncate("data.txt", 2)']], expected: { puts: ['data.txt: "ol"']; says: ['data.txt: "ol"'] }],
      [args: [['f = open("data.txt", "a"); f.write("more\\n"); f.flush()', 'os.truncate("data.txt", 2)', 'f.write("x"); f.close()']], expected: { puts: ['data.txt: "olx"']; says: ['data.txt: "olx"'] }],
      /** every mode, and every way of writing */
      [args: [['with open("data.txt", "a+") as f: f.seek(0); print(f.read()); f.write("x\\n"); f.seek(0); print(f.read())']], expected: { puts: ['data.txt: "old\\nx\\n"']; printed: ["old", "", "old", "x", ""]; says: ['data.txt: "old\\nx\\n"'] }],
      [args: [['with open("data.txt", "w+") as f: f.write("new\\n"); f.seek(0); print(f.read())']], expected: { puts: ['data.txt: "new\\n"']; printed: ["new", ""]; says: ['data.txt: "new\\n"'] }],
      [args: [['with open("data.txt", "r+") as f: f.seek(1); f.write("X"); print(f.read())']], expected: { puts: ['data.txt: "oXd\\n"']; printed: ["d", ""]; says: ['data.txt: "oXd\\n"'] }],
      [args: [['with open("data.txt", "r+b") as f: f.seek(6); f.write(b"x")']], expected: { puts: ["data.txt: 7 bytes"]; says: ["data.txt: 7 bytes"] }],
      [args: [['n = os.open("data.txt", os.O_RDWR)', 'print(os.pread(n, 2, 1), os.pwrite(n, b"X", 1)); os.close(n)']], expected: { puts: ['data.txt: "oXd\\n"']; printed: ["b'ld' 1"]; says: ['data.txt: "oXd\\n"'] }],
      [args: [['open("data.txt", "x")']], expected: { raised: "FileExistsError"; puts: []; told: []; says: ['data.txt: "old\\n"'] }],
      [args: [['with open("new.txt", "x") as f: f.write("n")']], expected: { puts: ['new.txt: ""', 'new.txt: "n"']; says: ['data.txt: "old\\n"', 'new.txt: "n"'] }],
      [args: [['f = open("data.txt", "a"); f.write("row\\n"); f.flush(); os.fsync(f.fileno())', 'f.write("row 2\\n"); f.close()']], expected: { puts: ['data.txt: "old\\nrow\\n"', 'data.txt: "old\\nrow\\nrow 2\\n"']; says: ['data.txt: "old\\nrow\\nrow 2\\n"'] }],
      [args: [['f = open("data.txt", "r+b", buffering=0); f.write(b"1"); os.fsync(f.fileno())', 'f.seek(0); f.write(b"2"); f.close()']], expected: { puts: ['data.txt: "1ld\\n"', 'data.txt: "2ld\\n"']; says: ['data.txt: "2ld\\n"'] }],
      [args: [['import mmap', 'with open("data.txt", "r+b") as f: mmap.mmap(f.fileno(), 0)']], expected: { raised: "OSError"; puts: []; told: []; says: ['data.txt: "old\\n"'] }],
      /** one that is left open is closed as the program ends, with what Python had yet to hand over */
      [args: [['f = open("data.txt", "a")', 'f.write("left open\\n")']], expected: { puts: []; atTheEnd: ['data.txt: "old\\nleft open\\n"']; says: ['data.txt: "old\\nleft open\\n"'] }],
      [args: [['n = os.open("data.txt", os.O_WRONLY | os.O_APPEND)', 'os.write(n, b"left open\\n")']], expected: { puts: []; atTheEnd: ['data.txt: "old\\nleft open\\n"']; says: ['data.txt: "old\\nleft open\\n"'] }],
      /** renamed, deleted and replaced while it is open */
      [args: [['f = open("data.txt", "a"); f.write("row\\n")', 'os.rename("data.txt", "b.txt")', 'f.close()']], expected: { puts: ["move data.txt to b.txt", 'b.txt: "old\\nrow\\n"']; says: ['b.txt: "old\\nrow\\n"'] }],
      [args: [['f = open("data.txt", "a"); f.write("row\\n"); f.flush()', 'os.remove("data.txt")', 'print(os.path.exists("data.txt"), os.fstat(f.fileno()).st_size)', 'f.close()']], expected: { puts: ["delete data.txt"]; printed: ["False 8"]; says: [] }],
      [args: [['f = open("data.txt", "a"); f.write("row\\n")', 'os.remove("data.txt")', 'with open("data.txt", "w") as g: g.write("again\\n")', 'f.close()']], expected: { puts: ["delete data.txt", 'data.txt: ""', 'data.txt: "again\\n"']; says: ['data.txt: "again\\n"'] }],
      [args: [['old = open("data.txt", "a"); old.write("gone\\n")', 'with open("tmp.txt", "w") as f: f.write("new\\n")', 'os.replace("tmp.txt", "data.txt"); old.close()', 'print(os.listdir(), open("data.txt").read())']], expected: { puts: ['tmp.txt: ""', 'tmp.txt: "new\\n"', 'data.txt: "new\\n"', "delete tmp.txt"]; printed: ["['data.txt'] new", ""]; says: ['data.txt: "new\\n"'] }],
      [args: [['with open("tmp.txt", "w") as f: f.write("new\\n")', 'open("data.txt").close(); os.replace("tmp.txt", "data.txt"); os.remove("data.txt")', 'print(os.path.exists("data.txt"))', 'with open("data.txt", "w") as f: f.write("again\\n")']], expected: { puts: ['tmp.txt: ""', 'tmp.txt: "new\\n"', 'data.txt: "new\\n"', "delete tmp.txt", "delete data.txt", 'data.txt: ""', 'data.txt: "again\\n"']; printed: ["False"]; says: ['data.txt: "again\\n"'] }],
      [args: [['f = open("data.txt")', 'os.remove("data.txt")', 'print(os.fstat(f.fileno()).st_size, f.read())']], expected: { puts: ["delete data.txt"]; printed: ["4 old", ""]; says: [] }],
      /** what Python's own modules do with them */
      [args: [['import fileinput', 'for line in fileinput.input("data.txt", inplace=True): print(line.upper(), end="")']], expected: { puts: ["move data.txt to data.txt.bak", 'data.txt: ""', 'data.txt: "OLD\\n"', "delete data.txt.bak"]; says: ['data.txt: "OLD\\n"'] }],
      [args: [['import shutil', 'shutil.copy("data.txt", "c.txt"); shutil.move("c.txt", "d.txt")']], expected: { puts: ['c.txt: ""', 'c.txt: "old\\n"', "move c.txt to d.txt"]; says: ['data.txt: "old\\n"', 'd.txt: "old\\n"'] }],
      [args: [['import zipfile', 'for name in "ab":', '  with zipfile.ZipFile("z.zip", "a") as z: z.writestr(name, name)', 'print(zipfile.ZipFile("z.zip").testzip(), zipfile.ZipFile("z.zip").namelist())']], expected: { puts: ['z.zip: ""', "z.zip: 101 bytes", "z.zip: 180 bytes"]; printed: ["None ['a', 'b']"]; says: ['data.txt: "old\\n"', "z.zip: 180 bytes"] }],
    ]
  >;

  /**
   * WHAT REPLACES A FILE WITHOUT READING IT IS MADE FROM WHAT THE PROGRAM LAST KNEW OF IT:
   * it reads the file, a classmate saves it, and the program replaces it, by whichever way.
   * What they wrote is taken out by nobody who hasn't seen it.
   */
  export type ReplacedUnread = Table<
    typeof runInFiles,
    [
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "w") as f: f.write(text + "row\\n")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ['data.txt: "old\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "w") as f: f.write(text + "row\\n")'], { isOpen: true }], expected: { puts: ['data.txt: "old\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\nrow\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'print(os.path.getsize("data.txt"), os.path.exists("data.txt"), os.listdir())', 'with open("data.txt", "w") as f: f.write(text + "row\\n")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ['data.txt: "old\\nrow\\n"']; printed: ["14 True ['data.txt']"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'os.truncate("data.txt", 0)']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ['data.txt: ""']; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'os.truncate("data.txt", 0)'], { isOpen: true }], expected: { puts: ['data.txt: ""']; says: ['data.txt: "CLASSMATE\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'with open("tmp.txt", "w") as f: f.write(text + "row\\n")', 'os.replace("tmp.txt", "data.txt")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ['tmp.txt: ""', 'tmp.txt: "old\\nrow\\n"', 'data.txt: "old\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\n"', 'tmp.txt: "old\\nrow\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'with open("tmp.txt", "w") as f: f.write(text + "row\\n")', 'os.replace("tmp.txt", "data.txt")'], { isOpen: true }], expected: { puts: ['tmp.txt: ""', 'tmp.txt: "old\\nrow\\n"', 'data.txt: "old\\nrow\\n"', "delete tmp.txt"]; says: ['data.txt: "old\\nCLASSMATE\\nrow\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'os.remove("data.txt")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ["delete data.txt"]; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      /** what it wrote it knows too, and a try that was refused taught it nothing */
      [args: [['with open("data.txt", "w") as f: f.write("mine\\n")', 'classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "w") as f: f.write("again\\n")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it"]; puts: ['data.txt: "mine\\n"', 'data.txt: "again\\n"']; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'try:', '  with open("data.txt", "w") as f: f.write(text + "row\\n")', 'except PermissionError: pass', 'with open("data.txt", "w") as f: f.write(text + "row\\n")']], expected: { raised: "PermissionError"; told: ["somebody else had changed it", "somebody else had changed it"]; puts: ['data.txt: "old\\nrow\\n"', 'data.txt: "old\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\n"'] }],
      /** unless it reads it again */
      [args: [['text = open("data.txt").read()', 'classmate("old\\nCLASSMATE\\n")', 'text = open("data.txt").read()', 'with open("data.txt", "w") as f: f.write(text + "row\\n")']], expected: { puts: ['data.txt: "old\\nCLASSMATE\\nrow\\n"']; says: ['data.txt: "old\\nCLASSMATE\\nrow\\n"'] }],
      /** and one that never read it replaces what is there, whatever an earlier program had read */
      [args: [['classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "w") as f: f.write("mine\\n")']], expected: { puts: ['data.txt: "mine\\n"']; says: ['data.txt: "mine\\n"'] }],
      [args: [['classmate("old\\nCLASSMATE\\n")', 'os.remove("data.txt")']], expected: { puts: ["delete data.txt"]; says: [] }],
      [args: [['classmate("old\\nCLASSMATE\\n")', 'with open("data.txt", "w") as f: f.write("mine\\n")'], { before: ['open("data.txt").read()'] }], expected: { puts: ['data.txt: "mine\\n"']; says: ['data.txt: "mine\\n"'] }],
    ]
  >;
}
