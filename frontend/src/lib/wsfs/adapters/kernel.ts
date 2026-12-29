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
import { contents } from "../../kernels/python/contents";
import { lineFeeds } from "../../line-ends";
import type { Metadata, Version } from "../contract";
import type { Path } from "../paths";
import { Withdrawn } from "../waiting";
import type { Submission, Workspace } from "../workspace";
import { makeChange, readInTheEnd, type FileOverride, type Hold, type Wait } from ".";

const DIRECTORY = { directory: true } as const;

const measureSize = (contents: Contents) =>
  typeof contents === "string"
    ? new TextEncoder().encode(contents).byteLength
    : contents.byteLength;

/** Whether a file that says `one` says what a program read. An open file has line feeds, whatever its versions have. */
const isTheSame = (one: Contents, read: Contents) =>
  typeof one === "string" && typeof read === "string" ? lineFeeds(one) === lineFeeds(read) : contents.equal(one, read);

/**
 * The filesystem of the programs that run on one kernel over `workspace`, by path.
 *
 * Reads prefer `fileOverride` (an open document) to stored content. Writes go through
 * `fileOverride` first, as they do for the editor. Every change waits for what the
 * server says of it in the end (`makeChange`), and so does a read of what isn't here
 * yet. `hold` is told of each wait, and has to be able to end it: without that, a
 * program that nobody runs any more would write its file whenever the server is back.
 *
 * A WRITE IS MADE ON WHAT THE PROGRAM HAD READ, never on what the file is at by then.
 * A program that read a file, and writes it once a classmate has saved it, would take
 * out what they wrote in the name of somebody who never saw it. WHAT THAT WAS COMES
 * WITH THE WRITE, as the text it was, and nothing of it is kept here: a program may have a file
 * open and read it again, so one note for each file would be of the wrong reading.
 *
 * - If the file still says that, the write names the version that says so. Whoever made
 *   that version, the program has read what it would take out.
 * - If it doesn't, the write is refused, or merged (`fileOverride`).
 * - `null`: the program goes by there being no such file. If there is one, it isn't
 *   written over: what the program wrote is kept in its History.
 *
 * WHETHER THERE IS A FILE IS KNOWN FROM THE TREE ALONE. "It can't be read now" is
 * never said as "there is none": a program that hears that makes the file anew.
 */
export const filesystem = (
  workspace: Workspace,
  hold: Hold,
  fileOverride?: FileOverride,
): FileSystem.CreateReadWrite => {
  const make = <Made extends Submission>(doing: Exclude<Wait["doing"], "read">, path: Path, change: () => Made) => makeChange(workspace, { doing, path, change, hold });

  const entryAt = (path: Path): Metadata | undefined =>
    workspace.index().at(path);

  /** What the file says to a program that reads it now. `isLost`: the server has the file and not its bytes. */
  const look = async (path: Path, { id }: Metadata): Promise<{ contents: Contents; version: Version | undefined; isLost?: boolean }> => {
    const open = fileOverride?.get(path);
    if (open !== undefined) return { contents: open.text, version: open.version };
    const inHand = workspace.shown(id);
    const { version, payload } =
      inHand?.payload !== undefined ? { ...inHand, payload: inHand.payload } : await readInTheEnd(() => workspace.showing(id), { path, hold });
    return payload.kind === "text"
      ? { contents: payload.text, version: version ?? undefined }
      : { contents: payload.bytes, version: version ?? undefined, isLost: payload.missing };
  };

  /** What the program wrote can't be the file's, and is kept beside it. */
  const keepBeside = async (path: Path, entry: Metadata, value: Contents, why: string): Promise<never> => {
    if (value.length > 0) await make("save", path, () => workspace.keep(entry.id, value));
    throw new Error(`${path} was not saved: ${why}.${value.length > 0 ? " What was written is in the file's History." : ""}`);
  };

  /** What the file says, if that is still what the program had read. One that can't be read has moved on: what the program read could be. */
  const lookFor = async (path: Path, entry: Metadata, read: Contents) => {
    const now = await look(path, entry).catch((reason) => {
      if (reason instanceof Withdrawn) throw reason;
    });
    return now && isTheSame(now.contents, read) ? now : undefined;
  };

  const save = async (path: Path, entry: Metadata, value: Contents, read: Contents | null): Promise<void> => {
    if (read === null) return keepBeside(path, entry, value, "there is a file of that name, which the program hasn't read");
    if (typeof value === "string" && typeof read === "string" && fileOverride?.put(path, value, read)) return;
    const madeFrom = (await lookFor(path, entry, read))?.version;
    if (madeFrom === undefined) return keepBeside(path, entry, value, "somebody else had changed it");
    await make("save", path, () => workspace.write(path, value, undefined, madeFrom));
  };

  return {
    get: async (path) => {
      const entry = entryAt(path);
      if (entry === undefined) return undefined;
      if (entry.type === "folder") return DIRECTORY;
      const now = await look(path, entry);
      if (now.isLost) throw new Error(`${path} can't be read: the server no longer has what was in it.`);
      return now.contents;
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
      return { size: measureSize((await look(path, entry)).contents), directory: false };
    },

    put: async (path, value, read) => {
      if (value === null) return void (await make("make", path, () => workspace.folder(path)));
      const entry = entryAt(path);
      if (entry !== undefined) return save(path, entry, value, read);
      // "make": if that is refused, there is no file, and no History that anything could be in.
      await make("make", path, () => workspace.create(path, value));
    },

    move: async ({ from, to }) => void (await make("move", from, () => workspace.move(from, to))),

    delete: async (path, read) => {
      const entry = entryAt(path);
      if (entry !== undefined && entry.type !== "folder" && read !== undefined && !(await lookFor(path, entry, read)))
        throw new Error(`${path} was not deleted: somebody else had changed it.`);
      await make("delete", path, () => workspace.remove(path));
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { kernel, readWhatCantBeRead } from "./adapters.harness";

type CantRead = "main.py can't be read (GET main.py: 500).";
type NotSeen = "main.py was not saved: there is a file of that name, which the program hasn't read. What was written is in the file's History.";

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
   * is waited for, until the program is stopped. If it says that it can't, that raises.
   * A program that goes by there being none all the same writes over nothing: what it
   * wrote is in the History.
   */
  export type Unreadable = Table<
    typeof readWhatCantBeRead,
    [
      [args: ["busy", ["stat"]], expected: { told: [{ size: 13; directory: false }]; waits: ["read main.py", "over"]; sent: [] }],
      [args: ["busy", ["get", "put"]], expected: { told: ["server's MAIN", "done"]; waits: ["read main.py", "over", "save main.py", "over"]; sent: ["write"] }],
      [args: ["stays busy", ["stat"]], expected: { told: ["main.py was not read: the program was stopped."]; waits: ["read main.py", "over"]; sent: [] }],
      [
        args: ["can't", ["get", "put", "get", "put"]],
        expected: {
          told: [CantRead, NotSeen, "server's MAIN", "done"];
          waits: ["read main.py", "over", "save main.py", "over", "read main.py", "over", "save main.py", "over"];
          sent: ["write beside", "write"];
        },
      ],
      [args: ["moved on, and stays busy", ["get", "put"]], expected: { told: ["server's MAIN", "main.py was not read: the program was stopped."]; waits: ["read main.py", "over", "read main.py", "over"]; sent: [] }],
      [
        args: ["moved on, and can't", ["get", "put"]],
        expected: {
          told: ["server's MAIN", "main.py was not saved: somebody else had changed it. What was written is in the file's History."];
          waits: ["read main.py", "over", "read main.py", "over", "save main.py", "over"];
          sent: ["write beside"];
        },
      ],
    ]
  >;
}
