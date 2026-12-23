/**
 * What `FileTree.svelte`'s test snippets are handed, as `h`. Imported by the
 * component as a type only, so it never reaches a build.
 */
import { toast } from "svelte-sonner";
import { Model } from "./FileTree.svelte";
import { NotStored } from "../wsfs";
import { index as indexOf } from "../wsfs/paths";
import { setHeaders } from "./headers";
import type { Metadata } from "../wsfs/contract";
import type { Watcher } from "../wsfs/changes";
import { entriesFor, type Spec } from "./tree-drops.harness";

export { frames, needsRealLayout, sleep } from "$lib/harness";
export { NotStored };

/**
 * A workspace that holds three entries and refuses every gesture.
 *
 * The panel is what is under test, not the filesystem behind it: every
 * mutation here returns a promise that never settles, so a click that would
 * write is drawn exactly as it is drawn in the app -- the tree moves first,
 * the workspace is told after -- without a server to tell.
 */
const entryAt = (
  id: string,
  name: string,
  type: "file" | "folder",
  parent: string | null = null,
): Metadata => ({
  id,
  name,
  type,
  parent,
  name_version: id,
  parent_version: id,
  deleted_version: id,
  content_version: null,
  modified_at: null as never,
});

const workspaceWith = (view: ReadonlyMap<string, Metadata>) => {
  const pending = () => new Promise<never>(() => {});
  const createSubmission = () => ({ transaction: "test", settled: pending() });
  return {
    entries: () => view,
    index: () => indexOf(view),
    watch: () => () => {},
    read: () => pending(),
    create: () => ({ ...createSubmission(), entry: "new" }) as never,
    folder: () => ({ ...createSubmission(), entry: "new" }) as never,
    move: createSubmission,
    remove: createSubmission,
    room: {
      settle: () => pending(),
      open: () => pending(),
      warm: () => pending(),
      stored: () => pending(),
      handOver: () => pending(),
    },
  } as never;
};

/** `main.py` beside a `lib/` holding one file, which is enough of both. */
const workspace = (file = "main.py") =>
  workspaceWith(
    new Map([
      ["a", entryAt("a", file, "file")],
      ["b", entryAt("b", "lib", "folder")],
      ["c", entryAt("c", "util.py", "file", "b")],
    ]),
  );

export const createWritableModel = () => new Model(workspace());

/**
 * Told at BOTH levels, which is how a consumer is meant to say it: the model
 * so the tree is built without the gestures, the prop so the panel offers
 * nothing that uses them. See `Model.readonly`.
 */
export const createSealedModel = () => new Model(workspace(), { readonly: true });

/**
 * A tree whose file has text shown above it, as a starter file does.
 *
 * The header table is global to the module, and stays as the last test set
 * it -- so this uses a path no other test's tree has, rather than `main.py`,
 * and every other test keeps an unclaimed file.
 */
export const SPOKEN_FOR = "greet.py";
export const createSpokenForModel = () => {
  setHeaders([{ path: SPOKEN_FOR, metadata_text: "## Write a program that greets somebody" }]);
  return new Model(workspace(SPOKEN_FOR));
};

/**
 * A writable panel whose workspace ANSWERS, and writes down what it was asked
 * to make: an upload of a folder waits for each folder's create to settle
 * before making what goes inside it, which the workspace above never lets
 * happen.
 */
export const createRecordingModel = () => {
  const creations: { path: string; content: string | Uint8Array; kind: "file" | "folder" }[] = [];
  let next = 0;
  const createAnswer = () => ({
    transaction: `test-${++next}`,
    settled: Promise.resolve({ rejected: false }),
    entry: `made-${next}`,
  });
  const base = workspace() as Record<string, unknown>;
  const model = new Model({
    ...base,
    create: (path: string, content: string | Uint8Array) => {
      creations.push({ path, content, kind: "file" });
      return createAnswer();
    },
    folder: (path: string) => {
      creations.push({ path, content: "", kind: "folder" });
      return createAnswer();
    },
  } as never);
  return { model, creations };
};

/** A writable panel whose workspace can't store a file's bytes, for `reason`. */
export const createRefusingModel = (reason: Error) =>
  new Model({
    ...(workspace() as Record<string, unknown>),
    create: () => ({ transaction: "test", settled: Promise.reject(reason), entry: "refused" }),
  } as never);

/** What the app is telling the person, as a title and what is under it. */
export const readToasts = () =>
  toast.getActiveToasts().map(({ title, description }) => `${title}: ${description}`);

/**
 * A workspace that two people delete from: `deleteElsewhere` is somebody
 * else's deletion arriving, and one made in the tree goes to the same place.
 * `removals` is what the model announced of files, as `path, own or not`.
 */
export const createDeletingModel = () => {
  const view = new Map([
    ["a", entryAt("a", "mine.py", "file")],
    ["b", entryAt("b", "lib", "folder")],
    ["c", entryAt("c", "theirs.py", "file", "b")],
  ]);
  const watchers = new Set<Watcher>();
  const mark = (id: string, by: string, kind: "removal" | "restoration") => {
    view.set(id, { ...view.get(id)!, deleted: kind === "removal", deleted_version: by });
    watchers.forEach((watcher) => watcher([{ kind, entry: id, by }]));
    return { transaction: by, settled: Promise.resolve({ rejected: false }) };
  };
  const base = workspaceWith(view) as Record<string, unknown>;
  const model = new Model({
    ...base,
    watch: (watcher: Watcher) => (watchers.add(watcher), () => watchers.delete(watcher)),
    remove: (path: string) => mark(indexOf(view).at(path)!.id, "OURS", "removal"),
    undelete: async (id: string) => mark(id, "BACK", "restoration").settled,
  } as never);
  const removals: string[] = [];
  model.subscribe({
    removal: ({ path }, isOwn) => {
      if (!path.endsWith("/")) removals.push(`${path}, ${isOwn ? "own" : "not own"}`);
    },
  });
  return { model, removals, deleteElsewhere: (id: string) => mark(id, "THEIRS", "removal") };
};

/**
 * What a drop from a file manager carries: an entry for each of `spec`
 * (see `tree-drops.harness.ts`), or -- `as: "text"` -- what dragging a row
 * of the tree carries, which is no file at all.
 */
export const transferOf = (spec: Spec, as: "files" | "text" = "files") => ({
  types: as === "files" ? ["Files"] : ["text/plain"],
  items:
    as === "files"
      ? entriesFor(spec).map((entry) => ({
          kind: "file",
          type: "",
          webkitGetAsEntry: () => entry,
          getAsFile: () => null,
        }))
      : [],
  files: [],
  dropEffect: "none",
  effectAllowed: "all",
});

/**
 * A drag event carrying `transfer`, at `target` -- a row in the tree's shadow
 * root, or the tree's own element for the space between rows. Composed, as a
 * real one is, or it would never leave the shadow root. Returned, so a test
 * can ask whether it was taken.
 */
export const dragFiles = (
  target: Element,
  type: "dragenter" | "dragover" | "dragleave" | "drop",
  transfer: ReturnType<typeof transferOf>,
) => {
  const event = new Event(type, { bubbles: true, composed: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  target.dispatchEvent(event);
  return event;
};

/** The tree's own element, which a drag between rows is over. */
export const hostIn = (panel: HTMLElement): HTMLElement => {
  const host = panel.querySelector<HTMLElement>("file-tree-container");
  if (!host) throw new Error("the panel drew no tree");
  return host;
};

/** What is marked as where a drop would land: the root, and the paths of any rows. */
export const readDropMarks = (panel: HTMLElement) => ({
  root: hostIn(panel).hasAttribute("data-root-drop-target"),
  rows: rows(panel)
    .filter((row) => row.getAttribute("data-item-drag-target") === "true")
    .map((row) => row.dataset.itemPath),
});

/** Long enough for the tree to have drawn its rows. */
export const waitForRows = () => new Promise<void>((resolve) => setTimeout(resolve, 250));

/** The tree draws its rows in a shadow root, so nothing finds them by luck. */
export const rows = (panel: HTMLElement): HTMLElement[] => {
  const host = panel.querySelector("file-tree-container");
  const root = host?.shadowRoot;
  if (!root) throw new Error("the tree drew no shadow root");
  return [...root.querySelectorAll<HTMLElement>('[data-type="item"]')];
};

export const pathsIn = (panel: HTMLElement) =>
  rows(panel).map((row) => row.dataset.itemPath);

export const rowFor = (panel: HTMLElement, path: string): HTMLElement => {
  const row = rows(panel).find((row) => row.dataset.itemPath === path);
  if (!row)
    throw new Error(
      `no row for ${path}; the tree drew ${pathsIn(panel).join(", ")}`,
    );
  return row;
};

/** The rename input a new entry is named in, while it is being named. */
export const findRenameInput = (panel: HTMLElement) =>
  panel
    .querySelector("file-tree-container")
    ?.shadowRoot?.querySelector("[data-item-rename-input]") ?? null;

/**
 * A right click where the row is, as a composed event.
 *
 * `composed` is not decoration: the panel reads `composedPath()` to find
 * which row was clicked, and an event without it never leaves the tree's
 * shadow root to be heard at all.
 */
export const rightClick = (row: HTMLElement) => {
  const box = row.getBoundingClientRect();
  row.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      composed: true,
      cancelable: true,
      button: 2,
      clientX: box.left + 8,
      clientY: box.top + box.height / 2,
    }),
  );
};

export const menuIn = (panel: HTMLElement): HTMLElement | null =>
  panel.querySelector('[data-file-tree-context-menu-root="true"]');

export const labelsIn = (panel: HTMLElement): string[] =>
  [...(menuIn(panel)?.querySelectorAll("button") ?? [])].map((button) =>
    (button.textContent ?? "").trim(),
  );

/** What the menu SAYS, as opposed to what it offers to do. */
export const notesIn = (panel: HTMLElement): string[] =>
  [...(menuIn(panel)?.querySelectorAll("p") ?? [])].map((note) =>
    (note.textContent ?? "").trim(),
  );

/** Every label the panel's own chrome offers, menus excluded. */
export const chromeLabels = (panel: HTMLElement): string[] =>
  [...panel.querySelectorAll<HTMLElement>("button")]
    .filter((button) => menuIn(panel)?.contains(button) !== true)
    .map((button) => (button.textContent ?? "").trim());

export const buttonNamed = (panel: HTMLElement, label: string): HTMLElement => {
  const button = [...panel.querySelectorAll<HTMLElement>("button")].find(
    (button) => (button.textContent ?? "").trim() === label,
  );
  if (!button) throw new Error(`no button reading "${label}"`);
  return button;
};
