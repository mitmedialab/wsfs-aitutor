/**
 * The kernel's view of the workspace.
 *
 * Python blocks while these are answered, so every one of them is served from
 * state the client already holds: stream events prefetch content as they
 * arrive, and an open file is answered by its document rather than by anything
 * that was written down. What Python reads is what the editor shows.
 */
import type {
  FileSystem,
  Contents,
} from "../../kernels/python";
import type { Metadata } from "../contract";
import type { Path } from "../paths";
import type { Workspace } from "../workspace";
import type { FileOverride } from ".";

const DIRECTORY = { directory: true } as const;

/**
 * What bytes from the kernel are called. Python hands `put` a path and a
 * value and says nothing about type, so guessing a better one here would be
 * inventing a fact rather than carrying one.
 */
const OPAQUE = "application/octet-stream";

const measureSize = (contents: Contents) =>
  typeof contents === "string"
    ? new TextEncoder().encode(contents).byteLength
    : contents.byteLength;

/**
 * The Python kernel's filesystem over `workspace`, by path.
 *
 * Reads prefer `fileOverride` (an open document) to stored content. A blob
 * whose bytes the server has lost reads as no file at all, and `stat` answers
 * only from what is already in hand. Writes go through `fileOverride` first,
 * as they do for the editor, and every change waits for the server's answer.
 */
export const filesystem = (
  workspace: Workspace,
  fileOverride?: FileOverride,
): FileSystem.CreateReadWrite => {
  const entryAt = (path: Path): Metadata | undefined =>
    workspace.index().at(path);

  const contentsOf = async (path: Path): Promise<Contents | undefined> => {
    const payload = (await workspace.read(path)) ?? undefined;
    // A blob the store has lost is a file the kernel cannot find, not an empty one.
    if (payload === undefined || (payload.kind === "binary" && payload.missing)) return undefined;
    return payload.kind === "text" ? payload.text : payload.bytes;
  };

  return {
    get: async (path) => {
      const entry = entryAt(path);
      if (entry === undefined) return undefined;
      if (entry.type === "folder") return DIRECTORY;
      return fileOverride?.get(path) ?? contentsOf(path);
    },

    listDirectory: async (path) => {
      const holder = path === "" ? undefined : entryAt(path);
      if (path !== "" && holder?.type !== "folder") return undefined;
      return workspace
        .index()
        .under(path)
        .map((entry) => entry.name);
    },

    /**
     * Answered from what is in hand, which is why the prefetch exists. Falling
     * through to a read here would make `os.stat` cost a round trip.
     */
    stat: async (path) => {
      const entry = entryAt(path);
      if (entry === undefined) return undefined;
      if (entry.type === "folder") return { size: 0, directory: true };

      const override = fileOverride?.get(path);
      if (override !== undefined)
        return { size: measureSize(override), directory: false };

      const payload = workspace.readCached(path);
      return payload === undefined
        ? undefined
        : {
            size: measureSize(payload.kind === "text" ? payload.text : payload.bytes),
            directory: false,
          };
    },

    put: async (path, value) => {
      // The filesystem's caller waits for the server's answer, because a
      // script that writes a file and reads it back expects to be told.
      if (value === null) {
        await workspace.folder(path).settled;
        return;
      }
      /**
       * Through the door first, both ways. A script writing a file somebody
       * has open is the commonest way a shared document gets left describing
       * a file that has moved on, and it is the one case a client can fix at
       * the source rather than repair afterwards.
       */
      const isTaken =
        typeof value === "string"
          ? await fileOverride?.put(path, value)
          : await fileOverride?.replace?.(path, value, OPAQUE);
      if (isTaken) return;
      await workspace.write(path, value).settled;
    },

    move: async ({ from, to }) => void (await workspace.move(from, to).settled),

    delete: async (path) => void (await workspace.remove(path).settled),
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { kernel } from "./adapters.harness";

declare namespace filesystem {
  /**
   * Python's view, every answer out of state the client holds: a folder is a
   * directory, an open file is what its document says, a size is counted in
   * bytes, a file whose content is not in hand has no `stat` rather than a
   * wrong one, and a folder is made with `null`.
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
}
