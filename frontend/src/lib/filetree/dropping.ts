/**
 * The tree resolves a drop target from the ROW under the pointer: a folder row
 * is that folder, a file row is the folder holding it, and a row that sits at
 * the top level is the root. Empty space is no row at all, so a drop there
 * resolves to nothing and the drag is simply abandoned -- which leaves a tree
 * whose only way out of a directory is landing on a top-level FILE, and trees
 * that have none, or none on screen, with no way out at all.
 *
 * This is the missing half: below the last row, and on the header, the tree's
 * own surface means the root. Everything else -- what a drag carries, what
 * `canDrag` refuses, the events a drop announces -- is the tree's, unchanged.
 *
 * And the other kind of drag, which the tree ignores entirely: FILES, brought
 * in from outside the page (`fileDropsIn`, at the bottom). They land by the
 * same rule, and are marked the way the tree marks its own drop targets.
 */

import type {
  FileTreeBatchOperation,
  FileTreeDragAndDropConfig,
  FileTreeDropContext,
  FileTreeDropTarget,
} from "@pierre/trees";
import type { Unsubscribe } from "./events";

/** The only operation a drop is ever made of. */
type Move = Extract<FileTreeBatchOperation, { type: "move" }>;

/** What the tree calls a drop that landed inside no directory. */
const ROOT: FileTreeDropTarget = {
  directoryPath: null,
  flattenedSegmentPath: null,
  hoveredPath: null,
  kind: "root",
};

/** The tree's own selector for a row; anything else the pointer is over is not one. */
const ROW = '[data-type="item"]';

/** Marks the host while a drop on it would land at the root. */
const MARKER = "data-root-drop-target";

/** `"src/lib/utils.ts"` → `"utils.ts"`, `"src/lib/"` → `"lib/"`. */
export const basename = (path: string): string => {
  const withoutSlash = path.endsWith("/") ? path.slice(0, -1) : path;
  const cut = withoutSlash.lastIndexOf("/");
  const name = cut < 0 ? withoutSlash : withoutSlash.slice(cut + 1);
  return path.endsWith("/") ? `${name}/` : name;
};

/**
 * What a drag actually carries. A selected directory brings its contents with
 * it, so anything already inside one is not moved a second time.
 */
export const findCarriedPaths = (paths: readonly string[]): readonly string[] => {
  const directories = paths.filter((path) => path.endsWith("/"));
  return [...new Set(paths)].filter(
    (path) =>
      !directories.some((directory) => path !== directory && path.startsWith(directory)),
  );
};

/** The tree, narrowed to what a drop on the root needs of it. */
export type Subject = {
  /** The paths a drag that has just started is carrying. */
  getDraggedPaths(): readonly string[];
  /** Whether the root is already using a name, under either kind. */
  isTaken(name: string): boolean;
  move(from: string, to: string): void;
  batch(operations: readonly FileTreeBatchOperation[]): void;
};

/**
 * A drop's moves, or `null` where there is nothing to do -- every entry
 * dragged out of the same directory it would land in.
 */
const plan = (draggedPaths: readonly string[]): Move[] | null => {
  const operations = draggedPaths
    .map((from): Move => ({ type: "move", from, to: basename(from) }))
    .filter((operation) => operation.from !== operation.to);
  return operations.length === 0 ? null : operations;
};

/**
 * The name a move would land on that the root cannot give it -- one another
 * entry already answers to, or one two dragged entries both want.
 *
 * The tree rehearses a multi-entry drop against a throwaway store so a batch
 * that cannot finish never starts; that store is not public, so this asks the
 * question the rehearsal was there to answer instead.
 */
const findClash = (
  operations: readonly Move[],
  isTaken: (name: string) => boolean,
): string | null => {
  const targetNames = new Set<string>();
  for (const operation of operations) {
    const name = operation.to.endsWith("/") ? operation.to.slice(0, -1) : operation.to;
    if (targetNames.has(name) || isTaken(name)) return operation.to;
    targetNames.add(name);
  }
  return null;
};

/**
 * Makes the tree's empty space a drop target that means the root, and returns
 * the way to take it back off again.
 *
 * The tree's own handlers still run first and still resolve nothing there, so
 * nothing is being overridden -- this only picks up the drop the tree let fall.
 */
export const rootDropsIn = (
  container: HTMLElement,
  config: FileTreeDragAndDropConfig,
  subject: Subject,
): Unsubscribe => {
  /** The drag in flight, if it started on one of this tree's rows. */
  let dragPaths: readonly string[] | null = null;

  /** The row under the pointer, if the pointer is over one at all. */
  const onRow = (event: DragEvent): boolean =>
    event
      .composedPath()
      .some((node) => node instanceof Element && node.matches(ROW));

  const mark = (active: boolean): void => {
    if (active) container.setAttribute(MARKER, "true");
    else container.removeAttribute(MARKER);
  };

  /** Asked on every move of the pointer, the way the tree asks it. */
  const isAllowed = (draggedPaths: readonly string[]): boolean =>
    config.canDrop?.({ draggedPaths, target: ROOT }) !== false;

  const drop = (draggedPaths: readonly string[]): void => {
    const context: FileTreeDropContext = { draggedPaths, target: ROOT };
    if (!isAllowed(draggedPaths)) return;

    const operations = plan(draggedPaths);
    if (operations === null) return;

    const clash = findClash(operations, subject.isTaken);
    if (clash !== null)
      return config.onDropError?.(`Destination already exists: "${clash}"`, context);

    try {
      const [only] = operations;
      if (operations.length === 1 && only !== undefined)
        subject.move(only.from, only.to);
      else subject.batch(operations);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return config.onDropError?.(reason, context);
    }

    config.onDropComplete?.({
      ...context,
      operation: operations.length === 1 ? "move" : "batch",
    });
  };

  // The tree's own row handler has already run by the time this does, so a
  // drag it refused arrives prevented, and one it allowed arrives with the
  // selection it decided to carry.
  const onDragStart = (event: DragEvent): void => {
    dragPaths = null;
    if (event.defaultPrevented || !onRow(event)) return;
    const paths = findCarriedPaths(subject.getDraggedPaths());
    if (paths.length > 0) dragPaths = paths;
  };

  const onDragOver = (event: DragEvent): void => {
    if (dragPaths === null) return;
    if (onRow(event) || !isAllowed(dragPaths)) return mark(false);
    mark(true);
    // Without this the browser refuses the drop before anyone is asked.
    event.preventDefault();
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "move";
  };

  // `relatedTarget` is retargeted to the host for anything inside the tree's
  // shadow root, so this only fires for a pointer that has actually left.
  const onDragLeave = (event: DragEvent): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && container.contains(next)) return;
    mark(false);
  };

  const onDrop = (event: DragEvent): void => {
    const paths = dragPaths;
    dragPaths = null;
    mark(false);
    if (paths === null || onRow(event)) return;
    event.preventDefault();
    drop(paths);
  };

  const onDragEnd = (): void => {
    dragPaths = null;
    mark(false);
  };

  container.addEventListener("dragstart", onDragStart);
  container.addEventListener("dragover", onDragOver);
  container.addEventListener("dragleave", onDragLeave);
  container.addEventListener("drop", onDrop);
  container.addEventListener("dragend", onDragEnd);

  return () => {
    container.removeEventListener("dragstart", onDragStart);
    container.removeEventListener("dragover", onDragOver);
    container.removeEventListener("dragleave", onDragLeave);
    container.removeEventListener("drop", onDrop);
    container.removeEventListener("dragend", onDragEnd);
    mark(false);
  };
};

/* -------------------------------------------------------------------------
 * Files from outside
 * ---------------------------------------------------------------------- */

/**
 * What a row says about where a drop on it lands: the attributes the tree
 * draws on every row (`data-item-path`, `data-item-type`,
 * `data-item-parent-path`), and the folder segment of a flattened row if
 * that is what the pointer is on (`data-item-flattened-subitem`).
 */
export type RowFacts = {
  /** A folder's ends in `/`. */
  path: string;
  type: "file" | "folder";
  /** The folder holding the row, which the tree leaves off a top-level row. */
  parentPath?: string;
  segment?: string;
};

/**
 * The folder a drop lands in -- `""` for the root -- by the rule the tree
 * applies to its own rows: a folder row is that folder, a file row is the
 * folder holding it, a file at the top level is the root, and so is no row at
 * all (the space below the last one, and the header; see `rootDropsIn`).
 */
export const landingFolder = (row: RowFacts | undefined): string => {
  if (row === undefined) return "";
  if (row.segment?.endsWith("/")) return row.segment;
  if (row.type === "folder") return row.path;
  return row.parentPath ?? "";
};

/** The row a drag is over, and what it says -- or nothing, between rows. */
const rowUnder = (
  event: Event,
): { row: HTMLElement; facts: RowFacts } | undefined => {
  const path = event.composedPath();
  const row = path.find(
    (node): node is HTMLElement => node instanceof HTMLElement && node.matches(ROW),
  );
  const at = row?.dataset.itemPath;
  if (row === undefined || at === undefined) return undefined;
  const segment = path
    .find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.hasAttribute("data-item-flattened-subitem"),
    )
    ?.getAttribute("data-item-flattened-subitem");
  return {
    row,
    facts: {
      path: at,
      type: row.dataset.itemType === "folder" ? "folder" : "file",
      parentPath: row.dataset.itemParentPath,
      segment: segment ?? undefined,
    },
  };
};

/**
 * The attribute the tree's own stylesheet paints a drop target's row with.
 * The tree sets it from its drag session, which a drag from outside never
 * has -- so it is set here, on the row itself, for as long as it is meant.
 */
const ROW_MARKER = "data-item-drag-target";

/** Whether a drag is carrying files from outside the page, rather than text or a row. */
const carriesFiles = (event: DragEvent): boolean =>
  Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** What a tree that takes files from outside needs from whoever gives it them. */
export type FileDrops = {
  /**
   * Whether a drop is taken at all, asked as the drag moves. When it is not,
   * nothing is marked and the pointer says so.
   */
  isAccepting: () => boolean;
  /**
   * The drop, and the folder it landed in (`""` is the root). Read
   * `transfer` before returning: the browser empties it once the event is
   * over.
   */
  onDrop: (transfer: DataTransfer, folder: string) => void;
};

/**
 * Makes the tree take FILES dragged in from outside the page -- the desktop,
 * a file manager -- and returns the way to stop.
 *
 * The tree's own handlers ignore such a drag, since it started on none of its
 * rows, and so does `rootDropsIn`; a row dragged within the tree carries text,
 * not files, and is ignored here. While files are over the tree, the folder
 * they would land in is marked: the root with the same marker as a row
 * dropped on the root, a folder on its row.
 *
 * A tree that is not `isAccepting` still answers the drag, with "none": a file
 * dropped on a page that says nothing is OPENED by the browser, in place of
 * the page.
 */
export const fileDropsIn = (container: HTMLElement, drops: FileDrops): Unsubscribe => {
  /** The rows marked as where the drop would land; the root is the host's marker. */
  let markedRows: HTMLElement[] = [];

  const unmark = (): void => {
    for (const row of markedRows) row.removeAttribute(ROW_MARKER);
    markedRows = [];
    container.removeAttribute(MARKER);
  };

  /**
   * Marks `folder`, finding its row where the hovered one lives. On every
   * move, not once: `rootDropsIn` takes the root's marker off whenever a drag
   * leaves for somewhere it cannot place, and a row scrolled away and back is
   * a new element.
   */
  const mark = (folder: string, near: HTMLElement | undefined): void => {
    if (folder === "") {
      for (const row of markedRows) row.removeAttribute(ROW_MARKER);
      markedRows = [];
      container.setAttribute(MARKER, "true");
      return;
    }
    container.removeAttribute(MARKER);
    const root = near?.getRootNode() ?? container.shadowRoot ?? container;
    const rows = [...(root as ParentNode).querySelectorAll<HTMLElement>(ROW)].filter(
      (row) => row.dataset.itemPath === folder,
    );
    for (const row of markedRows) if (!rows.includes(row)) row.removeAttribute(ROW_MARKER);
    for (const row of rows) row.setAttribute(ROW_MARKER, "true");
    markedRows = rows;
  };

  const onDragOver = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    if (!drops.isAccepting()) {
      unmark();
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "none";
      return;
    }
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
    const under = rowUnder(event);
    mark(landingFolder(under?.facts), under?.row);
  };

  // As `rootDropsIn`'s: only for a pointer that has actually left the tree.
  const onDragLeave = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    const next = event.relatedTarget;
    if (next instanceof Node && container.contains(next)) return;
    unmark();
  };

  const onDrop = (event: DragEvent): void => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    unmark();
    if (!drops.isAccepting() || event.dataTransfer === null) return;
    drops.onDrop(event.dataTransfer, landingFolder(rowUnder(event)?.facts));
  };

  container.addEventListener("dragenter", onDragOver);
  container.addEventListener("dragover", onDragOver);
  container.addEventListener("dragleave", onDragLeave);
  container.addEventListener("drop", onDrop);

  return () => {
    container.removeEventListener("dragenter", onDragOver);
    container.removeEventListener("dragover", onDragOver);
    container.removeEventListener("dragleave", onDragLeave);
    container.removeEventListener("drop", onDrop);
    unmark();
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace landingFolder {
  /** The tree's own rule for a dragged row, applied to files from outside. */
  export type ByRow = Table<
    typeof landingFolder,
    [
      [args: [row: { path: "lib/"; type: "folder" }], expected: "lib/"],
      [args: [row: { path: "lib/deep/"; type: "folder"; parentPath: "lib/" }], expected: "lib/deep/"],
      [args: [row: { path: "lib/util.py"; type: "file"; parentPath: "lib/" }], expected: "lib/"],
      [args: [row: { path: "main.py"; type: "file" }], expected: ""],
    ]
  >;

  /** Between rows, below the last one, on the header: the root. */
  export type NoRow = Table<typeof landingFolder, [[args: [row: undefined], expected: ""]]>;

  /** A flattened row is as many folders as it has segments; the one under the pointer is meant. */
  export type FlattenedSegment = Table<
    typeof landingFolder,
    [
      [args: [row: { path: "a/b/c/"; type: "folder"; segment: "a/b/" }], expected: "a/b/"],
      [args: [row: { path: "a/b/c/"; type: "folder"; segment: "a/b/c/" }], expected: "a/b/c/"],
    ]
  >;
}
