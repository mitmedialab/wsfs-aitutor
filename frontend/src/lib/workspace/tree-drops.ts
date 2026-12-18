/**
 * Files and folders dragged onto the tree from outside the page, walked into
 * what an upload is made of: every file with its path under the folder it
 * was dropped on, and every folder, so that an empty one is made too.
 *
 * Read off `webkitGetAsEntry()`, which is the only way a drop says it brought
 * a FOLDER: `dataTransfer.files` lists one as a single empty file nothing can
 * read. NOTHING HERE CHANGES A WORKSPACE -- `FileTree.svelte` hands what this
 * finds to the same `receive` the Upload button does, so a drop is an upload
 * and nothing more.
 */
import type { Path } from "./tree-paths";

/** What this reads of a `FileSystemFileEntry`. */
export type FileEntry = {
  isFile: true;
  isDirectory: false;
  name: string;
  file(onFile: (file: File) => void, onError?: (error: unknown) => void): void;
};

/** What this reads of a `FileSystemDirectoryEntry`. */
export type FolderEntry = {
  isFile: false;
  isDirectory: true;
  name: string;
  createReader(): {
    readEntries(onEntries: (entries: Entry[]) => void, onError?: (error: unknown) => void): void;
  };
};

export type Entry = FileEntry | FolderEntry;

/** What a drop brought: each file with its path, and every folder (ending in `/`). */
export type DroppedFiles = { files: { path: Path; file: File }[]; folders: Path[] };

const isEntry = (one: Entry | File): one is Entry => "isFile" in one && "isDirectory" in one;

const fileOf = (entry: FileEntry) =>
  new Promise<File>((resolve, reject) => entry.file(resolve, reject));

/**
 * Everything in a folder. A reader hands its entries over in batches --
 * Chrome's hold a hundred -- until one comes back empty, so a folder read
 * once is a folder read short.
 */
const childrenOf = async (folder: FolderEntry): Promise<Entry[]> => {
  const reader = folder.createReader();
  const children: Entry[] = [];
  for (;;) {
    const batch = await new Promise<Entry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (batch.length === 0) return children;
    children.push(...batch);
  }
};

const joinParts = (parts: readonly DroppedFiles[]): DroppedFiles => ({
  files: parts.flatMap((part) => part.files),
  folders: parts.flatMap((part) => part.folders),
});

const walk = async (entry: Entry, within: Path): Promise<DroppedFiles> => {
  if (entry.isFile)
    return { files: [{ path: `${within}${entry.name}`, file: await fileOf(entry) }], folders: [] };
  const folder = `${within}${entry.name}/`;
  const below = joinParts(
    await Promise.all((await childrenOf(entry)).map((child) => walk(child, folder))),
  );
  return { files: below.files, folders: [folder, ...below.folders] };
};

/**
 * Everything at and under what was dropped, as paths relative to where it
 * was dropped, in the order it was found. A plain `File` is one the browser
 * gave no entry for, and lands under its own name.
 */
export const walkDrop = async (droppedItems: readonly (Entry | File)[]): Promise<DroppedFiles> =>
  joinParts(
    await Promise.all(
      droppedItems.map((one) =>
        isEntry(one) ? walk(one, "") : { files: [{ path: one.name, file: one }], folders: [] },
      ),
    ),
  );

/**
 * What a drop is carrying, read while it still can be: the browser empties a
 * `DataTransfer` once its `drop` event is over, so this is called during it
 * and only the walk is left for later.
 *
 * An entry where the browser has one, the file where it has not -- a
 * `DataTransfer` made by a script has files and no entries -- and the plain
 * list of files from a browser that offers no items at all.
 */
export const readDropItems = (
  transfer: Pick<DataTransfer, "items" | "files">,
): (Entry | File)[] => {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === "file");
  if (items.length === 0) return Array.from(transfer.files ?? []);
  return items.flatMap((item): (Entry | File)[] => {
    const entry = item.webkitGetAsEntry?.() as Entry | null | undefined;
    if (entry) return [entry];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `tree-drops.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { readTransferOfShape, walkDropOf } from "./tree-drops.harness";

declare namespace walkDrop {
  /** A file dropped on its own is its own name. */
  export type OneFile = Expect<
    Invoke<typeof walkDropOf, [droppedSpec: { "main.py": "print(1)\n" }]>,
    "=",
    { files: [["main.py", "print(1)\n"]]; folders: [] }
  >;

  /**
   * A folder keeps its name and everything in it keeps its place, an empty
   * folder included: it is written down even though no file implies it.
   */
  export type AFolder = Expect<
    Invoke<
      typeof walkDropOf,
      [droppedSpec: { proj: { "a.py": "A"; sub: { "b.txt": "B" }; empty: {} }; "top.md": "T" }]
    >,
    "=",
    {
      files: [["proj/a.py", "A"], ["proj/sub/b.txt", "B"], ["top.md", "T"]];
      folders: ["proj/", "proj/sub/", "proj/empty/"];
    }
  >;

  /** A folder read in batches is read until the reader runs dry. */
  export type EveryBatch = Expect<
    Invoke<
      typeof walkDropOf,
      [droppedSpec: { big: { "1.py": "1"; "2.py": "2"; "3.py": "3"; "4.py": "4"; "5.py": "5" } }, batch: 2]
    >,
    "=",
    {
      files: [["big/1.py", "1"], ["big/2.py", "2"], ["big/3.py", "3"], ["big/4.py", "4"], ["big/5.py", "5"]];
      folders: ["big/"];
    }
  >;
}

declare namespace readDropItems {
  /** An entry where there is one, the file where there is not, and the plain list without items. */
  export type Fallbacks = Table<
    typeof readTransferOfShape,
    [
      [args: [shape: "entries"], expected: ["entry:a.py", "entry:lib"]],
      [args: [shape: "files without entries"], expected: ["file:a.py"]],
      [args: [shape: "no items"], expected: ["file:a.py", "file:b.py"]],
      [args: [shape: "text only"], expected: []],
    ]
  >;
}
