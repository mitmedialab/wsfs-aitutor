/**
 * The kernel's view of the workspace.
 *
 * Python blocks while these are answered, so they are served from state the
 * client already holds where it holds it: stream events prefetch content as they
 * arrive, and an open file is answered by its document rather than by anything
 * that was written down. What Python reads is what the editor shows.
 */
import type {
  FileSystem,
  Contents,
} from "../../kernels/python";
import { lineFeeds } from "../../line-ends";
import type { Id, Metadata, Version } from "../contract";
import type { Path } from "../paths";
import { Withdrawn } from "../waiting";
import type { Submission, Workspace } from "../workspace";
import { makeChange, readInTheEnd, type FileOverride, type Hold, type Wait } from ".";

const DIRECTORY = { directory: true } as const;

const measureSize = (contents: Contents) =>
  typeof contents === "string"
    ? new TextEncoder().encode(contents).byteLength
    : contents.byteLength;

/**
 * What a program was told that a file says, and the version that says it. Both come
 * from one answer. `version`: none, if what it was told is in no version yet, as what
 * people are typing. `isLost`: the server has the file and not its bytes.
 */
type Seen = { contents: Contents; version: Version | undefined; isLost?: boolean };

/** Whether a file that says `one` says what a program saw. An open file has line feeds, whatever its versions have. */
const isTheSame = (one: Contents, seen: Contents) =>
  one === seen || (typeof one === "string" && typeof seen === "string" && lineFeeds(one) === lineFeeds(seen));

/**
 * The filesystem of one program over `workspace`, by path. `beginRun` is to be called as
 * a program starts, on a kernel that was there before: what the kernel itself looked at
 * as it was made says nothing of what this program has seen.
 *
 * Reads prefer `fileOverride` (an open document) to stored content. Writes go through
 * `fileOverride` first, as they do for the editor. Every change waits for what the
 * server says of it in the end (`makeChange`), and so does a read of what isn't here
 * yet. `hold` is told of each wait, and has to be able to end it: without that, a
 * program that nobody runs any more would write its file whenever the server is back.
 *
 * WHAT THE PROGRAM HAS SEEN OF EACH FILE IS WRITTEN DOWN HERE, and a write is made on
 * that, never on what the file is at by then. A program that read a file, and writes
 * it once a classmate has saved it, would take out what they wrote in the name of
 * somebody who never saw it.
 *
 * - A read answers a text together with its version, and that is what was seen.
 * - `stat` says how large a file is, not what it says. It counts for a file that the
 *   program has not seen at all, since `open(path, "w")` looks no closer.
 * - The program's own write is what it has seen from then on.
 * - A file that it hasn't seen, or that couldn't be read when it looked, it can't
 *   write. What it wrote is kept in the file's History.
 *
 * WHETHER THERE IS A FILE IS KNOWN FROM THE TREE ALONE. "It can't be read now" is
 * never said as "there is none": a program that hears that makes the file anew.
 */
export const filesystem = (
  workspace: Workspace,
  hold: Hold,
  fileOverride?: FileOverride,
): FileSystem.CreateReadWrite & { beginRun: () => void } => {
  /** By entry, since a file may be renamed while the program runs. `undefined`: it was looked at and couldn't be read. */
  const seenFiles = new Map<Id, Seen | undefined>();

  const make = <Made extends Submission>(doing: Exclude<Wait["doing"], "read">, path: Path, change: () => Made) => makeChange(workspace, { doing, path, change, hold });

  const entryAt = (path: Path): Metadata | undefined =>
    workspace.index().at(path);

  /** What the file says to a program that reads it now. */
  const look = async (path: Path, { id }: Metadata): Promise<Seen> => {
    const open = fileOverride?.get(path);
    if (open !== undefined) return { contents: open.text, version: open.version };
    const inHand = workspace.shown(id);
    const { version, payload } =
      inHand?.payload !== undefined ? { ...inHand, payload: inHand.payload } : await readInTheEnd(() => workspace.showing(id), { path, hold });
    return payload.kind === "text"
      ? { contents: payload.text, version: version ?? undefined }
      : { contents: payload.bytes, version: version ?? undefined, isLost: payload.missing };
  };
  const lookFor = async (path: Path, entry: Metadata): Promise<Seen> => {
    try {
      return await look(path, entry);
    } catch (reason) {
      if (!seenFiles.has(entry.id)) seenFiles.set(entry.id, undefined);
      throw reason;
    }
  };

  /** The version that a write of the program's is made on: one that says what it has seen. */
  const madeOn = async (path: Path, entry: Metadata): Promise<Version | undefined> => {
    const seen = seenFiles.get(entry.id);
    if (seen === undefined || workspace.shown(entry.id)?.version === seen.version) return seen?.version;
    // A newer one that says the same was seen as well. So was the save that a tab made of its text as it was closed.
    const now = await look(path, entry).catch((reason) => {
      if (reason instanceof Withdrawn) throw reason;
    });
    return now && isTheSame(now.contents, seen.contents) ? now.version : seen.version;
  };

  const save = async (path: Path, entry: Metadata, value: Contents) => {
    const seen = seenFiles.get(entry.id);
    if (typeof value === "string" && typeof seen?.contents === "string" && fileOverride?.put(path, value, seen.contents)) {
      seenFiles.set(entry.id, { contents: value, version: undefined });
      return;
    }
    const madeFrom = await madeOn(path, entry);
    if (madeFrom === undefined) {
      if (value.length > 0) await make("save", path, () => workspace.keep(entry.id, value));
      throw new Error(`${path} was not saved: the program hasn't read what it says.${value.length > 0 ? " What was written is in the file's History." : ""}`);
    }
    const { transaction } = await make("save", path, () => workspace.write(path, value, undefined, madeFrom));
    seenFiles.set(entry.id, { contents: value, version: transaction });
  };

  return {
    beginRun: () => seenFiles.clear(),

    get: async (path) => {
      const entry = entryAt(path);
      if (entry === undefined) return undefined;
      if (entry.type === "folder") return DIRECTORY;
      const seen = await lookFor(path, entry);
      seenFiles.set(entry.id, seen);
      if (seen.isLost) throw new Error(`${path} can't be read: the server no longer has what was in it.`);
      return seen.contents;
    },

    listDirectory: async (path) => {
      const holder = path === "" ? undefined : entryAt(path);
      if (path !== "" && holder?.type !== "folder") return undefined;
      return workspace
        .index()
        .under(path)
        .map((entry) => entry.name);
    },

    look: async (path) => {
      const entry = entryAt(path);
      return entry && { directory: entry.type === "folder" };
    },

    /**
     * Answered from what is in hand, which is why the prefetch exists. A size can
     * only be measured by reading, so where the text isn't here yet this costs a
     * round trip, and waits for a server that is out of reach.
     */
    stat: async (path) => {
      const entry = entryAt(path);
      if (entry === undefined) return undefined;
      if (entry.type === "folder") return { size: 0, directory: true };
      const seen = await lookFor(path, entry);
      if (!seenFiles.has(entry.id)) seenFiles.set(entry.id, seen);
      return { size: measureSize(seen.contents), directory: false };
    },

    put: async (path, value) => {
      if (value === null) return void (await make("make", path, () => workspace.folder(path)));
      const entry = entryAt(path);
      if (entry !== undefined) return save(path, entry, value);
      const { entry: made, transaction } = await make("save", path, () => workspace.create(path, value));
      seenFiles.set(made, { contents: value, version: transaction });
    },

    move: async ({ from, to }) => void (await make("move", from, () => workspace.move(from, to))),

    delete: async (path) => void (await make("delete", path, () => workspace.remove(path))),
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { kernel, readWhatCantBeRead } from "./adapters.harness";

type CantRead = "main.py can't be read (GET main.py: 500).";
type NotRead = "main.py was not saved: the program hasn't read what it says. What was written is in the file's History.";

declare namespace filesystem {
  /**
   * Python's view: a folder is a directory, an open file is what its document says,
   * a size is counted in bytes, and a folder is made with `null`.
   */
  export type Serves = Expect<
    Invoke<typeof kernel, []>,
    "=",
    {
      getFolder: { directory: true };
      getMissing: undefined;
      getFile: "server's MAIN";
      getOpen: "typed, unsaved é";
      root: ["lib", "main.py"];
      ofAFile: undefined;
      statFolder: { size: 0; directory: true };
      statFile: { size: 13; directory: false };
      statOpen: { size: 17; directory: false };
      requestOps: ["create"];
      takenPaths: ["main.py"];
    }
  >;

  /**
   * A FILE THAT CAN'T BE READ NOW IS NEVER SAID NOT TO BE THERE. A server that is busy
   * is waited for, until the program is stopped. If it says that it can't, that raises,
   * and the program can't write the file before it has read it: what it wrote is in
   * the History.
   */
  export type Unreadable = Table<
    typeof readWhatCantBeRead,
    [
      [args: ["busy", ["stat", "put"]], expected: { told: [{ size: 13; directory: false }, "done"]; waits: ["read main.py", "over", "save main.py", "over"]; sent: ["write"] }],
      [args: ["busy", ["get", "put"]], expected: { told: ["server's MAIN", "done"]; waits: ["read main.py", "over", "save main.py", "over"]; sent: ["write"] }],
      [args: ["stays busy", ["stat"]], expected: { told: ["main.py was not read: the program was stopped."]; waits: ["read main.py", "over"]; sent: [] }],
      [
        args: ["can't", ["stat", "stat", "put", "get", "put"]],
        expected: {
          told: [CantRead, { size: 13; directory: false }, NotRead, "server's MAIN", "done"];
          waits: ["read main.py", "over", "read main.py", "over", "save main.py", "over", "save main.py", "over"];
          sent: ["write beside", "write"];
        },
      ],
      [args: ["can't", ["get", "put"]], expected: { told: [CantRead, NotRead]; waits: ["read main.py", "over", "save main.py", "over"]; sent: ["write beside"] }],
      [args: ["moved on, and stays busy", ["get", "put"]], expected: { told: ["server's MAIN", "main.py was not read: the program was stopped."]; waits: ["read main.py", "over", "read main.py", "over"]; sent: [] }],
    ]
  >;
}
