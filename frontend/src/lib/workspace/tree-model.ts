/**
 * The file tree's state, over one workspace: which entry each row is
 * (`EntryMapping`), and the `Model` that holds it with the tree library's
 * own model and announces what happens to entries -- added, removed,
 * renamed, asked to open -- for the dock to follow.
 *
 * `FileTree.svelte` draws it; `tree-sync.svelte.ts` keeps it in step with the
 * workspace; `tree-paths.ts` is how its paths are spelled.
 */
import { Tree } from "../filetree";
import type { Workspace } from "../wsfs";
import { WithEvents } from "../with-events";
import type { Id, Path } from "./tree-paths";

export type { Id };

/**
 * What the mapping tells the world about, so nothing else has to.
 *
 * Both directions -- a change arriving from the workspace, and a gesture
 * going the other way -- pass through the table below, and only through it.
 * Deriving the announcements from its transitions is what makes it
 * impossible for one direction to announce and the other to forget.
 */
type Announce = {
  onAddition: (entry: Entry) => void;
  onRemoval: (entry: Entry, isOwn: boolean) => void;
  onRename: (entry: Entry, from: Path) => void;
};

/**
 * Where the tree has each entry.
 *
 * The workspace speaks in entry ids and the tree in paths, and this is the
 * table between them. It records the TREE's paths, not the workspace's: a
 * folder somebody else renames moves a whole subtree here in one step,
 * which is the entire reason for holding ids rather than re-deriving every
 * path and comparing them.
 */
class EntryMapping {
  readonly #byId = new Map<Id, Path>();
  readonly #byPath = new Map<Path, Id>();
  readonly #on: Announce;

  constructor(announce: Announce) {
    this.#on = announce;
  }

  at(entry: Id): Path | undefined {
    return this.#byId.get(entry);
  }

  of(path: Path): Id | undefined {
    return this.#byPath.get(path);
  }

  /**
   * Add or update an entry's place in the mapping.
   *
   * If `entry` already had a place in the mapping,
   * a `rename` will be announced.
   *
   * If `entry` was never in the mapping,
   * an `addition` will be announced.
   */
  set(entry: Id, path: Path): void {
    const existing = this.#byId.get(entry);
    if (existing === path) return;
    if (existing !== undefined) this.#byPath.delete(existing);
    this.#byId.set(entry, path);
    this.#byPath.set(path, entry);
    if (existing === undefined) this.#on.onAddition({ id: entry, path });
    else this.#on.onRename({ id: entry, path }, existing);
  }

  /**
   * Drops an entry and everything the tree keeps under it.
   *
   * Each of them is announced `removal`, deepest first.
   *
   * The deletion of a folder only triggers a workspace change
   * (via `workspace.watch`) to that specific entry,
   * so we must act on its children so that a user knows
   * that a potential file they're working on was deleted.
   *
   * `isOwn` for a deletion asked for in this tree, by the person looking.
   */
  uproot(entry: Id, isOwn = false): void {
    const path = this.#byId.get(entry);
    if (path === undefined) return;
    for (const child of this.#under(path)) this.#remove(...child, isOwn);
    this.#remove(entry, path, isOwn);
  }

  /**
   * Follows a move, carrying whatever was underneath -- and announcing each
   * of them, because their paths moved too even though nothing renamed them.
   */
  carry(entry: Id, from: Path, to: Path): void {
    for (const [child, path] of this.#under(from))
      this.set(child, to + path.slice(from.length));
    this.set(entry, to);
  }

  /** Everything strictly beneath `path`, which a folder carries with it. */
  #under(path: Path): [Id, Path][] {
    const dir = path.endsWith("/") ? path : `${path}/`;
    return [...this.#byId].filter(([, childPath]) => childPath.startsWith(dir));
  }

  #remove(id: Id, path: string, isOwn: boolean) {
    this.#byId.delete(id);
    this.#byPath.delete(path);
    this.#on.onRemoval({ id, path }, isOwn);
  }
}

/** An entry as anybody outside needs it: what it is, and where it is now. */
export type Entry = { id: Id; path: Path };
export type Directory = Entry & { children: Entry[] };
/** The entries under the root. */
export type Snapshot = Directory["children"];

type MinimalWorkspace = Pick<
  Workspace,
  | "room"
  | "index"
  | "entries"
  | "move"
  | "folder"
  | "create"
  | "remove"
  | "undelete"
  | "watch"
  /** Downloading a copy of a file is the one thing here that READS one. */
  | "read"
>;

/**
 * The tree's filesystem, announced.
 *
 * Every announcement carries the id AND the path, because upstream needs
 * both and neither is derivable from the other in time: a tab is keyed by
 * path, and the thing that outlives a rename is the id.
 *
 * These are announced whoever caused them. A file this user deleted and a
 * file somebody else deleted both need the tab closed, and a consumer that
 * had to work out which was which would get it wrong. So a removal says which:
 * `isOwn` is true of one asked for in this tree, which needs no explaining.
 */
export class Model extends WithEvents<{
  addition: [entry: Entry];
  removal: [entry: Entry, isOwn: boolean];
  rename: [entry: Entry, from: Path];
  open: [entry: Entry];
}> {
  readonly workspace: MinimalWorkspace;
  readonly mapping: EntryMapping;
  /** The underlying model of the `pierre-trees-svelte-suede` library*/
  readonly tree: Tree.Model;

  /** What has happened here that the workspace has not been told yet. */
  #deferredAnnouncements: (() => void)[] | undefined;
  #isSelecting = false;

  /**
   * Whether this workspace may be changed from the panel at all.
   *
   * HERE AS WELL AS ON THE COMPONENT, and it has to be. The panel decides
   * what to OFFER, which is a prop and can change; the tree decides what
   * gestures exist at all -- dragging a row onto a folder, F2 on a
   * selection -- and it is told once, in the options below, with no way to
   * be told again. So a panel handed a model that was never told is
   * read-only in every menu and still draggable, which is why the component
   * takes its default from here and guards the bridge for the case where
   * somebody sets one and not the other.
   */
  readonly readonly: boolean;

  /**
   * Whether a copy of the workspace, or of anything in it, may be taken.
   *
   * SEPARATE FROM `readonly`, which deliberately keeps Download: a panel
   * that cannot be changed is still one somebody may want a copy of. This
   * is for the workspaces where the copy is the thing to prevent -- a quiz
   * -- and only the panel reads it.
   */
  readonly downloadable: boolean;

  constructor(
    workspace: MinimalWorkspace,
    options?: { readonly?: boolean; downloadable?: boolean },
  ) {
    super();
    this.readonly = options?.readonly ?? false;
    this.downloadable = options?.downloadable ?? true;
    this.workspace = workspace;
    this.mapping = new EntryMapping({
      onAddition: (entry) =>
        this.enqueueAnnouncement(() => this.fire("addition", entry)),
      onRemoval: (entry, isOwn) =>
        this.enqueueAnnouncement(() => this.fire("removal", entry, isOwn)),
      onRename: (entry, from) =>
        this.enqueueAnnouncement(() => this.fire("rename", entry, from)),
    });
    this.tree = new Tree.Model({
      paths: [],
      renaming: !this.readonly,
      dragAndDrop: !this.readonly,
      /**
       * A folder whose only child is another folder keeps its own row.
       *
       * The tree's default is to draw `a/b/` as one row, which reads well
       * in a diff and badly in an explorer somebody is USING: the outer
       * folder then has nothing of its own to right click, to drop onto, or
       * to drag -- so the one gesture available on it is the one that acts
       * on the inner folder instead.
       */
      flattenEmptyDirectories: false,
    });
  }

  /**
   * Does what `act` does without saying so yet.
   *
   * A gesture has to square this model's own bookkeeping BEFORE the
   * workspace is told, because telling it recomputes and hands the change
   * straight back -- so anything still describing the world as it was gets
   * acted on. But a listener told at that moment would be told about a path
   * the workspace does not have yet, and reading at it would throw.
   *
   * So the table moves first and the news waits, until `announce`.
   *
   * Only ever called where a submission is certain to follow: deferred
   * announcements are released by the workspace changing, and one with no
   * submission behind it would wait for a change that never comes.
   */
  performAndDeferAnyAnnouncements(act: () => void): void {
    this.#deferredAnnouncements ??= [];
    act();
  }

  /** Says everything `performAndDeferAnyAnnouncements` put off, now that it is true. */
  announceDeferred(): void {
    const announcements = this.#deferredAnnouncements;
    this.#deferredAnnouncements = undefined;
    announcements?.forEach((announce) => announce());
  }

  /**
   * Shows an entry as the selected one, or clears the selection.
   *
   * A row is selected because its panel is in front, and a panel is in
   * front because its row was selected -- the same fact said in two places,
   * and each has to be able to hear the other without answering back.
   * Selecting a row is how a USER asks for something to be opened, so this
   * makes the row look right without asking for anything.
   *
   * An entry the tree has never heard of leaves the selection alone: not
   * knowing where something is is not a reason to stop showing where the
   * user is.
   */
  select(entry: Id | undefined): void {
    if (entry === undefined)
      return this.#quietly(() => this.tree.selection.clear());
    const path = this.mapping.at(entry);
    if (path === undefined || this.tree.selection.has(path)) return;
    this.#quietly(() => this.tree.selection.only(path));
  }

  /**
   * Clears the selection, but only if `entry` is what it is showing.
   *
   * A panel closing hands the front to another one, which has already
   * claimed the selection -- so this has to check rather than assume, and
   * then the order the two arrive in stops mattering.
   */
  deselect(entry: Id): void {
    const path = this.mapping.at(entry);
    if (path === undefined || !this.tree.selection.has(path)) return;
    this.select(undefined);
  }

  /** Whether the selection is being set from outside rather than by hand. */
  get isSelecting(): boolean {
    return this.#isSelecting;
  }

  #quietly(act: () => void): void {
    this.#isSelecting = true;
    try {
      act();
    } finally {
      this.#isSelecting = false;
    }
  }

  /** Announce now, or later if `performAndDeferAnyAnnouncements` is holding announcements. */
  enqueueAnnouncement(announcement: () => void): void {
    if (this.#deferredAnnouncements === undefined) announcement();
    else this.#deferredAnnouncements.push(announcement);
  }
}

export declare namespace Model {
  export { Entry };
}
