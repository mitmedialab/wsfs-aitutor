/**
 * The file tree's right-click menu: one menu for a row and for the empty
 * space around the rows, placed from outside the zoomed tree.
 *
 * A row's menu is the tree library's own actions, less the ones this panel
 * does not offer there, plus Download; the empty space's makes things at the
 * workspace root. A read-only panel's says so instead. `FileTree.svelte`
 * draws it on its surface; which names may not change is `tree-paths.ts`.
 */
import { ContextMenu, Tree, entries } from "../filetree";
import { pointAsRect } from "./utils";
import { nameIn, isSpokenFor, type Path } from "./tree-paths";

type Context = ContextMenu.Props["context"];
type Item = Tree.ContextMenu["item"];

/** What the menu and the strip below the tree both say, said once. */
export const READ_ONLY = "Read-only: nothing here can be changed.";

/** The workspace root, spelled the way the menu's mutations expect it. */
export const root: Item = { kind: "directory", name: "", path: "" };

/** The row a click landed on, if the tree drew one under it. */
const rowUnder = (event: MouseEvent): HTMLElement | undefined =>
  event
    .composedPath()
    .find(
      (node) => node instanceof HTMLElement && node.dataset.type === "item",
    ) as HTMLElement | undefined;

const inMenu = (event: Event): boolean =>
  event
    .composedPath()
    .some(
      (node) =>
        node instanceof HTMLElement &&
        node.dataset.fileTreeContextMenuRoot === "true",
    );

/**
 * The menu of one tree's panel. Read `context` to know whether it is open
 * and where; hand `openMenu` the surface's `contextmenu` events. Call it while
 * the component is being set up: it closes itself on a click elsewhere or
 * Escape.
 */
export const treeMenu = ({
  tree: treeOf,
  readonly: readonlyOf,
  downloadable: downloadableOf,
  keepACopy,
  askForFiles,
}: {
  /** The tree the menu is about, read afresh each time. */
  tree: () => Tree.Model;
  /** Whether the panel may change the workspace. */
  readonly: () => boolean;
  /** Whether Download is offered. */
  downloadable: () => boolean;
  /** Download what is at a path; `""` is the whole workspace. */
  keepACopy: (path: Path) => void;
  /** Open the file picker, for Upload. */
  askForFiles: () => void;
}) => {
  const tree = $derived(treeOf());
  const readonly = $derived(readonlyOf());
  const downloadable = $derived(downloadableOf());

  /**
   * EVERY MENU IN THIS PANEL IS THIS ONE.
   *
   * The tree draws its own for a row, and it used to. Two things were wrong
   * with leaving it to. A right click that misses every entry gets nothing
   * from it, and the space below the last row is most of the panel. And it
   * anchors a row's menu at the pointer's VIEWPORT coordinates, which the
   * browser multiplies again by whatever the panel is zoomed to -- at 200%
   * the menu opened twice as far down the page as the click. `MenuLayer` does
   * not save it: the top layer is what stops a menu being clipped by the
   * panel it opened in, and a `position: fixed` box inside something zoomed
   * is scaled wherever it ends up painted.
   *
   * So the tree is composed without one -- no snippet, no menu -- and this
   * surface answers both, from OUTSIDE the zoomed tree. That is what makes
   * the placement plain: a row's menu hangs under that row, a click on empty
   * space hangs from the pointer, and neither has heard of the text size.
   */
  let at = $state<{ x: number; y: number } | undefined>(undefined);
  /** Whose menu is open: an entry's, or -- when nothing -- the root's. */
  let on = $state<Item | undefined>(undefined);
  let surface = $state<HTMLElement>();

  /** The gap between a row and the menu it opened. A constant, in pixels. */
  const BELOW = 4;

  const dismiss = () => ((at = undefined), (on = undefined));

  /** The entry a row stands for, spelled the way the mutations expect it. */
  const itemIn = (row: HTMLElement): Item | undefined => {
    const path = row.dataset.itemPath;
    if (path === undefined) return undefined;
    const handle = tree.item(path);
    if (handle === null) return undefined;
    return {
      kind: handle.isDirectory() ? "directory" : "file",
      name: nameIn(path),
      path,
    };
  };

  const openMenu = (event: MouseEvent) => {
    dismiss();
    event.preventDefault();
    const row = rowUnder(event);
    const item = row === undefined ? undefined : itemIn(row);
    /**
     * Under the row, at its bottom edge -- not at the pointer, which is
     * somewhere in the middle of a row that may be 30px tall or 75. The row
     * is what the menu is about, so the row is what it hangs from.
     *
     * BUT ONLY WHERE THE ROW CAN BE BELIEVED.
     *
     * The pointer is inside the row it just hit -- that is what a hit test
     * means -- so a box that does NOT contain it was measured in some other
     * coordinate space than the one this menu is placed in. WebKit reports
     * exactly that for anything inside `zoom`: rects come back in the
     * zoomed element's own space, which is the viewport's divided by the
     * scale, while the pointer stays in the viewport's. The panel's own
     * offset is in that figure too, so the error is there on the FIRST row
     * and grows with every one after it -- at 80% the menu opened 40px
     * below the top row and 70px below one further down, and at 150% it
     * opened above them by more.
     *
     * Asking whether the two agree names no browser and undoes no scale,
     * and it stops being asked the day WebKit reports these the way
     * everything else does. Where they disagree the pointer wins: it never
     * came from layout, and a menu at the cursor is where a click on the
     * empty space below the last row already puts one.
     */
    const box = row?.getBoundingClientRect();
    at = {
      x: event.clientX,
      y:
        box !== undefined &&
        item !== undefined &&
        event.clientY >= box.top &&
        event.clientY <= box.bottom
          ? box.bottom + BELOW
          : event.clientY,
    };
    on = item;
    /** Right-clicking a row focuses it, as it did while the tree drew this. */
    if (item !== undefined) tree.focus.at(item.path);
  };

  const context = $derived.by((): Context | undefined => {
    if (!at || !surface) return undefined;
    return {
      anchorElement: surface,
      anchorRect: pointAsRect(at.x, at.y),
      close: dismiss,
      restoreFocus: () => {},
    };
  });

  /** Whichever menu this click asked for: an entry's, or the workspace's. */
  const actionsOn = (
    item: Item | undefined,
    open: Context,
  ): ContextMenu.Action[] =>
    item === undefined ? rootActions(open) : entryActions(item, open);

  /**
   * Two of the four the tree's own menu offers -- the other two need an entry
   * to act on and this menu has none -- and the two that are ABOUT the
   * workspace as a whole, which is the one thing only this menu can name.
   */
  const rootActions = (open: Context): ContextMenu.Action[] => {
    // Adding hands focus straight to the tree's rename input, which the
    // menu's usual focus restore would immediately steal back.
    const handOver = (act: () => void) => () => {
      open.close({ restoreFocus: false });
      act();
    };
    const downloadAction: ContextMenu.Action = {
      label: "Download",
      divided: !readonly,
      run: handOver(() => keepACopy("")),
    };
    const keepActions = downloadable ? [downloadAction] : [];
    if (readonly) return [{ label: READ_ONLY, note: true }, ...keepActions];
    return [
      {
        label: "New file",
        run: handOver(() => entries.add(tree, root, "file")),
      },
      {
        label: "New folder",
        run: handOver(() => entries.add(tree, root, "folder")),
      },
      ...keepActions,
      { label: "Upload", run: handOver(askForFiles) },
    ];
  };

  /**
   * The two the package offers on ANY entry, because it reads them as "make
   * one of these near here" -- inside a directory, beside a file. See below
   * for why a file is not offered them at all.
   *
   * Matched by label because that is all an `Action` carries. A rename
   * upstream turns this back into today's behavior rather than into an
   * error, which is the right way for it to fail: visible, and not a crash.
   */
  const creationLabels = new Set(["New file", "New folder"]);

  /**
   * The tree's four, plus a copy of this entry to keep.
   *
   * Slid in ahead of the destructive one rather than appended, so Delete
   * stays where a hand already expects it: at the bottom, behind a divider.
   *
   * MINUS THE TWO THAT MAKE SOMETHING, WHEN THIS IS A FILE. The package
   * lands a new entry beside a file rather than inside it, which is a
   * defensible reading and not this panel's: a menu opened on `main.py` that
   * offers "New folder" reads as a promise to put one IN it, and the folder
   * that then appears somewhere else is a surprise every time. The two
   * places that can honestly make one -- a folder's own menu, and the strip
   * at the top of the panel, which says the workspace root -- are the two
   * that keep them.
   */
  const entryActions = (item: Item, open: Context): ContextMenu.Action[] => {
    const downloadAction: ContextMenu.Action = {
      label: "Download",
      run: () => {
        open.close({ restoreFocus: false });
        keepACopy(item.path);
      },
    };
    const keepActions = downloadable ? [downloadAction] : [];
    // The one thing a read-only panel can do to an entry, and the reason the
    // other four are not here.
    if (readonly) return [{ label: READ_ONLY, note: true }, ...keepActions];

    const actions = ContextMenu.actions({ model: tree, item, context: open });
    const withheldLabels = new Set<string>();
    if (item.kind !== "directory")
      for (const one of creationLabels) withheldLabels.add(one);
    if (isSpokenFor(item.path)) {
      withheldLabels.add("Rename");
      withheldLabels.add("Delete");
    }
    const standard = actions.filter((action) => !withheldLabels.has(action.label));
    const destructive = standard.findIndex(
      (action) => !ContextMenu.isNote(action) && action.danger === true,
    );
    const before = destructive < 0 ? standard.length : destructive;
    return [...standard.slice(0, before), ...keepActions, ...standard.slice(before)];
  };

  $effect(() => {
    if (!at) return;
    const elsewhere = (event: Event) => void (inMenu(event) || dismiss());
    const dismissOnEscape = (event: KeyboardEvent) =>
      event.key === "Escape" && dismiss();
    window.addEventListener("pointerdown", elsewhere, true);
    window.addEventListener("keydown", dismissOnEscape, true);
    return () => {
      window.removeEventListener("pointerdown", elsewhere, true);
      window.removeEventListener("keydown", dismissOnEscape, true);
    };
  });

  return {
    /** Where the open menu hangs, and how it closes; undefined while shut. */
    get context() {
      return context;
    },
    /** Whose menu is open: an entry's, or -- when nothing -- the root's. */
    get on() {
      return on;
    },
    /** What the menu is drawn on and placed against: bind the panel's surface here. */
    get surface() {
      return surface;
    },
    set surface(element: HTMLElement | undefined) {
      surface = element;
    },
    openMenu,
    actionsOn,
  };
};
