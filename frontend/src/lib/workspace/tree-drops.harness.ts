/**
 * What `tree-drops.ts`'s tests call: folders spelled as objects, made into
 * the entries a drop hands over, and transfers of each shape a browser can
 * deliver. Imported by `tree-drops.ts` as a type only; `FileTree.harness.ts`
 * uses `entriesFor` to drop folders on the panel.
 */
import { readDropItems, walkDrop, type Entry } from "./tree-drops";

/** A string is a file holding that text; an object is a folder. */
export type Spec = { [name: string]: string | Spec };

/**
 * The entries a drop of `spec` would carry. Each folder's reader hands out
 * `batch` entries at a time, later rather than at once, as a real one does.
 */
export const entriesFor = (spec: Spec, batch = 100): Entry[] =>
  Object.entries(spec).map(([name, inside]): Entry => {
    if (typeof inside === "string")
      return {
        isFile: true,
        isDirectory: false,
        name,
        file: (onFile) => onFile(new File([inside], name)),
      };
    return {
      isFile: false,
      isDirectory: true,
      name,
      createReader: () => {
        let rest = entriesFor(inside, batch);
        return {
          readEntries: (onEntries) => {
            const now = rest.slice(0, batch);
            rest = rest.slice(batch);
            setTimeout(() => onEntries(now));
          },
        };
      },
    };
  });

/** What walking a drop of `droppedSpec` finds: each file's path and text, and every folder. */
export const walkDropOf = async (droppedSpec: Spec, batch?: number) => {
  const { files, folders } = await walkDrop(entriesFor(droppedSpec, batch));
  return {
    files: await Promise.all(
      files.map(async ({ path, file }): Promise<[string, string]> => [path, await file.text()]),
    ),
    folders,
  };
};

type Item = Pick<DataTransferItem, "kind" | "getAsFile" | "webkitGetAsEntry">;

const item = (entry: Entry | null, file: File | null, kind = "file"): Item => ({
  kind,
  getAsFile: () => file,
  webkitGetAsEntry: () => entry as FileSystemEntry | null,
});

/** A transfer of each shape a browser can deliver, by what it is called in the tests. */
const shapes = {
  /** A real drop from a file manager: every item has its entry. */
  entries: () => {
    const [file, folder] = entriesFor({ "a.py": "A", lib: {} });
    return { items: [item(file!, null), item(folder!, null)], files: [] };
  },
  /** A `DataTransfer` made by a script: files, and no entries. */
  "files without entries": () => ({ items: [item(null, new File(["A"], "a.py"))], files: [] }),
  /** A browser with no items at all, only the list of files. */
  "no items": () => ({ items: [], files: [new File(["A"], "a.py"), new File(["B"], "b.py")] }),
  /** Text dragged from somewhere: no file in it. */
  "text only": () => ({ items: [item(null, null, "string")], files: [] }),
};

/** What `readDropItems` takes out of a transfer of `shape`, each as `entry:` or `file:` and its name. */
export const readTransferOfShape = (shape: keyof typeof shapes) =>
  readDropItems(shapes[shape]() as never).map((one) =>
    "isFile" in one ? `entry:${one.name}` : `file:${one.name}`,
  );
