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
 * `open(path, "w")` too: the host is not told of an empty file that the program
 * is about to fill. Python's `flush()` does not reach the
 * host, and a run that is terminated mid-write never gets to `put` at all.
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
   */
  put(opts: { path: string; value: Contents | null }): SyncResult<undefined>;

  /**
   * Deletes a file or directory at a given path
   */
  delete(opts: { path: string }): SyncResult<undefined>;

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
};

const DIR_MODE = 16895; // 040777
const FILE_MODE = 33206; // 100666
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

  const readBytes = (path: string) => {
    const value = answered(custom.get({ path }));
    return value === null ? new Uint8Array() : contents.toBytes(value);
  };

  const writeBytes = (path: string, bytes: Uint8Array) =>
    changed(custom.put({ path, value: bytes }));

  type CustomNode = FS.FSNode & {
    timestamp?: number;
    /** Set while a stream holds contents the host has not been told about. */
    pendingSize?: number;
    /** The open stream that emptied this file, which the host hears of when it closes. */
    emptiedBy?: FS.FSStream;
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
   * An open file is only written back when it is closed, so what a stream holds
   * is more current than what the host would report. `os.path.exists` asks for the size
   * as well, so one that can't be had is no error.
   */
  const sizeOf = (node: FS.FSNode) => {
    const { pendingSize } = node as CustomNode;
    if (pendingSize !== undefined) return pendingSize;
    const result = custom.stat({ path: realPath(node) });
    const isUnknown = !result.ok && result.status !== NOT_FOUND && !(result.error instanceof InterruptedError);
    return isUnknown ? UNKNOWN_SIZE : answered(result).size;
  };

  const truncate = (node: FS.FSNode, size: number) => {
    if (!FS.isFile(node.mode)) throw new FS.ErrnoError(ERRNO_CODES["EINVAL"]);
    const path = realPath(node);
    writeBytes(path, resizeBytes(readBytes(path), size));
    (node as CustomNode).pendingSize = undefined;
  };

  const nodeOps: FS.NodeOps = {
    getattr: (node) => {
      logCall("nodeOps.getattr", { node: node.name, id: node.id });
      const { id: ino, mode, rdev } = node;
      const size = FS.isFile(mode) ? sizeOf(node) : 0;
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
      changed(custom.move({ path, newPath }));
      oldNode.name = newName;
    },

    unlink: (parent, name) => {
      logCall("nodeOps.unlink", { parent: parent.name, name });
      const path = realPath(parent, name);
      changed(custom.delete({ path }));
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

  /**
   * Open files hold their whole contents as bytes: reads and writes never touch
   * the host, only `open` and `close` do.
   */
  type CustomStream = FS.FSStream & {
    fileData?: Uint8Array;
    dirty?: boolean;
  };

  const bytesOf = (stream: FS.FSStream) => {
    const { fileData } = stream as CustomStream;
    if (fileData === undefined) throw new FS.ErrnoError(ERRNO_CODES["EPERM"]);
    return fileData;
  };

  /** Open, and holding what the host has not been told. */
  const unsavedStreams = new Set<FS.FSStream>();

  const grow = (stream: CustomStream, size: number) => {
    if (size > bytesOf(stream).length)
      stream.fileData = resizeBytes(stream.fileData!, size);
    return stream.fileData!;
  };

  const streamOps: FS.StreamOps = {
    open: (stream) => {
      const path = realPath(stream.object);
      logCall("streamOps.open", { path, flags: stream.flags });
      if (!FS.isFile(stream.object.mode)) return;
      const node = stream.object as CustomNode;
      const isEmptying = emptied === node;
      if (isEmptying) {
        // The host is told that the program looked at it now: Emscripten may know the file from long before, and asks nothing.
        const looked = custom.stat({ path });
        if (!looked.ok && looked.status !== NOT_FOUND) answered(looked);
        node.pendingSize = 0;
        node.emptiedBy = stream;
        unsavedStreams.add(stream);
      }
      Object.assign(stream as CustomStream, {
        fileData: node.emptiedBy === undefined ? readBytes(path) : new Uint8Array(),
        dirty: isEmptying,
      });
    },

    close: (stream) => {
      const path = realPath(stream.object);
      logCall("streamOps.close", { path });
      const { fileData, dirty } = stream as CustomStream;
      Object.assign(stream as CustomStream, {
        fileData: undefined,
        dirty: false,
      });
      const node = stream.object as CustomNode;
      if (node.emptiedBy === stream) node.emptiedBy = undefined;
      unsavedStreams.delete(stream);
      // Unless it is open a second time, and that one holds something still.
      if (![...unsavedStreams].some((one) => one.object === node)) node.pendingSize = undefined;
      if (dirty && fileData !== undefined) writeBytes(path, fileData);
    },

    read: (stream, buffer, offset, length, position) => {
      logCall("streamOps.read", { offset, length, position });
      if (length <= 0) return 0;
      const fileData = bytesOf(stream);
      const size = Math.min(fileData.length - position, length);
      if (size <= 0) return 0;
      buffer.set(fileData.subarray(position, position + size), offset);
      return size;
    },

    write: (stream, buffer, offset, length, position) => {
      logCall("streamOps.write", { offset, length, position });
      if (length <= 0) return 0;
      const fileData = grow(stream as CustomStream, position + length);
      fileData.set(buffer.subarray(offset, offset + length), position);
      Object.assign(stream.object as CustomNode, {
        timestamp: Date.now(),
        pendingSize: fileData.length,
      });
      (stream as CustomStream).dirty = true;
      unsavedStreams.add(stream);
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
      return bytesOf(stream).length;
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
    unsavedFiles: () => [...unsavedStreams].flatMap(({ fd }) => fd ?? []),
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

  /** The descriptors of open files holding what the host has not been told. */
  unsavedFiles(): number[] {
    return this.methods.unsavedFiles();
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
      /** The host hears that a program looks at a file that it is about to empty, though Python had seen it long before. */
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
}
