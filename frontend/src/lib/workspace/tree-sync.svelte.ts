/**
 * The file tree and the workspace, kept in step.
 *
 * Changes arriving from the workspace -- anybody's -- are drawn in the tree;
 * the tree's own gestures (a row added, dragged, renamed or deleted) are sent
 * to the workspace as transactions, or put back for a panel that may not
 * change anything. Both go through the model's mapping (`tree-model.ts`),
 * which is what announces them. A file named here opens once the workspace
 * holds it, and an upload adds its rows the way a person does.
 * `FileTree.svelte` starts this as it is set up.
 */
import { toast } from "svelte-sonner";
import { Tree } from "../filetree";
import { NotStored, type Change, type Creation, type Submission } from "../wsfs";
import { warmRoom } from "./collaborator";
import type { ChosenFile } from "./transfer";
import type { Model } from "./tree-model";
import { depth, pathInWorkspace, type Id, type Path } from "./tree-paths";

/**
 * Transactions this tree issued, so their echo can be ignored.
 *
 * An entry is dropped once the server has answered. Nothing arrives
 * attributed to a settled transaction that this has to skip -- the event
 * confirming it announces nothing at all, and the one case that DOES arrive
 * later, a refusal restoring a value one of these asserted, is marked
 * `retraction` and applied whether or not the id is still here.
 *
 * This cannot catch the FIRST echo of a gesture, and nothing could:
 * submitting recomputes the workspace and announces the change before the
 * call that submitted it has returned, so there is no moment at which to
 * write the transaction down first. What covers that gap is the rule below
 * -- the registry is made to match the tree BEFORE the workspace is told --
 * which leaves the echo with nothing to do. This is the cheaper answer for
 * every echo after it.
 */
const trackOwnSubmissions = () => {
  type Transaction = string;
  const transactions = new Set<Transaction>();
  const track = ({ transaction }: Submission) =>
    transactions.add(transaction);
  const untrack = ({ transaction }: Submission) =>
    transactions.delete(transaction);
  return {
    isTracked: ({ by }: Change) => transactions.has(by),
    trackUntilSettled: <T extends Submission>(submission: T) => {
      track(submission);
      const off = untrack.bind(null, submission);
      submission.settled.then(off, off);
      return submission;
    },
  };
};

/**
 * Keep `model`'s tree and its workspace in step, from now until the
 * component goes; returns how an upload adds its rows. Call it while the
 * component is being set up.
 */
export const syncTree = ({
  model: modelOf,
  readonly: readonlyOf,
  renames,
}: {
  /** The tree's state, read afresh each time. */
  model: () => Model;
  /** Whether the panel may change the workspace: a gesture is put back if not. */
  readonly: () => boolean;
  /** Whether moving `from` to `to` takes away a name that may not change. */
  renames: (from: Path, to: Path) => boolean;
}) => {
  const model = $derived(modelOf());
  const readonly = $derived(readonlyOf());
  const { workspace, mapping, tree } = $derived(model);
  const submissions = trackOwnSubmissions();

  /**
   * Files this tree has just named, waiting for the workspace to hold them.
   *
   * Announcing one as open before the workspace has it would hand a consumer
   * a path it cannot read. Nothing is waiting on the SERVER here -- the
   * outbox captures a create a microtask or two after `create` returns,
   * because hashing the content is async, and that is the whole delay.
   *
   * Held by id rather than by path: a rename landing in the same breath would
   * lose a path, and cannot lose an id.
   */
  const entriesToOpen = new Set<Id>();

  /**
   * What an uploaded file holds, waiting for the tree to ask for it.
   *
   * An upload is a hand-made entry with something already in it, and this is
   * the only difference between the two. It is left here rather than passed,
   * because passing it would mean a SECOND way to create an entry -- and the
   * one below is the way that keeps the mapping, the deferred announcements
   * and the outbox in step. So the upload adds a row like a person does, and
   * `add` finds the content here when it goes to create it.
   */
  const pendingUploads = new Map<Path, ChosenFile>();

  /**
   * What the create `add` last made is waiting for.
   *
   * An upload is the only thing that needs it, and it needs it badly. A
   * create names its parent by ID, and two of them sent in the same breath
   * are two requests in flight at once -- which the server is free to answer
   * in either order. Answer the child first and it names a folder that does
   * not exist yet, and it is refused, along with everything under it.
   *
   * Everywhere else these are seconds apart, because a person is typing
   * between them, and nothing has ever had to wait.
   */
  let lastSubmission: Submission | undefined;

  /**
   * What it is waiting for, read through a call.
   *
   * The assignment that fills it in happens inside the tree's own event, so
   * it is not one the compiler can see -- and a plain read straight after
   * clearing it is narrowed to `undefined` and refuses to have a `settled`.
   */
  const readLastSettled = (): Promise<unknown> | undefined => lastSubmission?.settled;

  const workspaceToTreeOperation = {
    remove: (entry: Id): Tree.BatchOperation | undefined => {
      const path = mapping.at(entry);
      if (path === undefined) return;
      mapping.uproot(entry);
      return { type: "remove", path, recursive: true };
    },
    modify: (entry: Id): Tree.BatchOperation | undefined => {
      const to = pathInWorkspace(workspace, entry);
      if (to === undefined) return workspaceToTreeOperation.remove(entry);
      const from = mapping.at(entry);
      if (from === undefined || from === to) return; // missing in tree mapping, will be handled by `materialize`
      mapping.carry(entry, from, to);
      return { type: "move", from, to, collision: "replace" };
    },
    /**
     * Add anything the workspace has that the tree does not.
     * Like when a folder is restored, its descendants return to the workspace,
     * but there's no change event.
     *
     * @todo If this is just to handle appearances after folders are restored,
     * should we limit the search over `workspace.workspace.entries()` for efficiency?
     */
    materialize: (): Tree.BatchOperation[] => {
      const missing: [Id, string][] = [];
      for (const { id } of workspace.entries().values()) {
        if (mapping.at(id) !== undefined) continue;
        const path = pathInWorkspace(workspace, id);
        if (path !== undefined) missing.push([id, path]);
      }
      // shallowest first so a folder is there before what lives in it.
      missing.sort(([, left], [, right]) => depth(left) - depth(right));
      const adds: Tree.BatchOperation[] = [];
      for (const [entry, path] of missing) {
        mapping.set(entry, path);
        if (tree.item(path) === null) adds.push({ type: "add", path });
      }
      return adds;
    },
  };

  const applyWorkspaceChanges = Object.assign(
    (changes: readonly Change[]) => {
      const removedIds = new Set<Id>();
      const keptIds = new Set<Id>();

      for (const change of changes) {
        const isOwnEcho =
          change.retraction === undefined && submissions.isTracked(change);
        if (isOwnEcho || change.kind === "write") continue;
        if (change.kind === "removal" || change.kind === "disappearance")
          removedIds.add(change.entry);
        else keptIds.add(change.entry);
      }
      if (removedIds.size === 0 && keptIds.size === 0) return;

      const operations = [
        ...[...removedIds].map(workspaceToTreeOperation.remove),
        ...[...keptIds].map(workspaceToTreeOperation.modify),
        ...workspaceToTreeOperation.materialize(),
      ].filter((operation) => operation !== undefined);

      if (operations.length === 0) return;

      applyWorkspaceChanges.wrap(() => tree.batch(operations));
    },
    {
      /** Are workspace changes actively being committed. */
      active: false,
      /** Execute an `fn` that constitutes workspace changes (and sets `active` accordingly)*/
      wrap: (fn: () => any) => {
        applyWorkspaceChanges.active = true;
        try {
          fn();
        } finally {
          applyWorkspaceChanges.active = false;
        }
      },
      /** Don't run the provided `fn` if workspace changes are active. */
      guard: (fn: () => any) =>
        applyWorkspaceChanges.active ? undefined : fn(),
    },
  );

  /*
   * A gesture squares the mapping and tells the workspace, in that order and
   * under `performAndDeferAnyAnnouncements` -- see `Model.performAndDeferAnyAnnouncements`
   * for why it is both of those.
   *
   * A create is the one that cannot square first: its id does not exist until
   * the workspace has been asked for it. `materialize` covers that by asking
   * the TREE what is already drawn rather than asking the mapping.
   */
  /**
   * Fill this file's room, once the file is one the server has heard of.
   *
   * Warming names an entry the host has to look up, and a create is an id and
   * an intention until it is accepted -- so asking straight away asks about a
   * file that does not exist yet, and is answered as such.
   *
   * NOTHING DEPENDS ON IT. Warming early only makes opening the file instant
   * later; a create that is refused, or a host that cannot be reached, costs
   * whoever opens it the second they would have waited anyway. So this is the
   * one call here that is allowed to fail quietly -- but not to fail loudly,
   * which is what it did when it was left floating.
   */
  const warmOnceMade = async (submission: Submission & { entry: Id }) => {
    try {
      if ((await submission.settled).rejected) return;
      await warmRoom(workspace, submission.entry);
    } catch {
      /* Opening the file is slower, and only the first time. */
    }
  };

  /**
   * An upload whose bytes the server would not keep, or was never sent, is in
   * no workspace: its row is taken back and the person told why. A file only
   * waiting for its answer is in the workspace already, and stays.
   */
  const takeBackIfUnstored = async ({ entry, settled }: Creation) => {
    try {
      await settled;
    } catch (reason) {
      const path = mapping.at(entry);
      if (path === undefined || workspace.entries().has(entry)) return;
      mapping.uproot(entry);
      applyWorkspaceChanges.wrap(() => tree.remove(path));
      toast.error(`${path} was not uploaded`, {
        description:
          reason instanceof NotStored
            ? reason.message
            : "The server could not be reached. Upload it again in a moment.",
        duration: Number.POSITIVE_INFINITY,
      });
    }
  };

  const add = (path: string) => {
    const isFolder = path.endsWith("/");
    const upload = pendingUploads.get(path);
    pendingUploads.delete(path);
    const submission = submissions.trackUntilSettled(
      isFolder
        ? workspace.folder(path)
        : workspace.create(path, upload?.content ?? "", upload?.mime),
    );
    const { entry } = submission;
    lastSubmission = submission;
    model.performAndDeferAnyAnnouncements(() => mapping.set(entry, path));
    if (isFolder) return;
    // An uploaded file is neither opened nor warmed. A person naming a file
    // is about to type into it, and one choosing forty of them is not -- and
    // forty rooms nobody has asked for is forty round trips to the host.
    if (upload !== undefined) return void takeBackIfUnstored(submission);
    entriesToOpen.add(entry);
    void warmOnceMade(submission);
  };

  const move = (from: string, to: string) => {
    const entry = mapping.of(from);
    if (entry === undefined) return;
    model.performAndDeferAnyAnnouncements(() => mapping.carry(entry, from, to));
    submissions.trackUntilSettled(workspace.move(from, to));
  };

  const remove = (path: string) => {
    const entry = mapping.of(path);
    if (entry === undefined) return;
    model.performAndDeferAnyAnnouncements(() => mapping.uproot(entry, true));
    submissions.trackUntilSettled(workspace.remove(path));
  };

  /**
   * A change the tree made that this panel will not pass on, put back.
   *
   * The BACKSTOP, not the mechanism. A model told it is read-only builds a
   * tree with neither renaming nor drag-and-drop, so the gesture that would
   * reach here never starts -- see `Model.readonly`. This is for the panel
   * handed `readonly` on its own, where the row can still be dragged: it
   * moves, and then it comes back, which is worse than never moving and far
   * better than a workspace quietly written to.
   *
   * Wrapped, because the tree announces the undo exactly as it announced the
   * change, and an unwrapped one would be heard here and undone again.
   */
  const undo = (put: () => void) => applyWorkspaceChanges.wrap(put);

  /**
   * A file named here opens once it is real. Nothing else does: `add` also
   * arrives for the first snapshot and for everybody else's work, and opening
   * on that would fling every file in the workspace onto the screen.
   */
  const openWhatWasNamed = () => {
    for (const entry of [...entriesToOpen]) {
      const path = pathInWorkspace(workspace, entry);
      if (path === undefined) continue;
      entriesToOpen.delete(entry);
      model.fire("open", { id: entry, path });
    }
  };

  $effect(() => {
    const stop = [
      workspace.watch((changes) => {
        applyWorkspaceChanges(changes);
        model.announceDeferred();
        openWhatWasNamed();
      }),
      tree.subscribe({
        add: ({ path }) =>
          applyWorkspaceChanges.guard(() =>
            readonly ? undo(() => tree.remove(path)) : add(path),
          ),
        move: ({ from, to }) =>
          applyWorkspaceChanges.guard(() =>
            readonly || renames(from, to)
              ? undo(() => tree.move(to, from))
              : move(from, to),
          ),
        rename: ({ sourcePath, destinationPath }) =>
          applyWorkspaceChanges.guard(() =>
            // `renames` as well as `readonly`, and for the same reason the
            // menu drops Rename: taking the item out of the menu does not
            // take the gesture off the row, and the tree renames from its own
            // input whatever the menu happens to be offering.
            readonly || renames(sourcePath, destinationPath)
              ? undo(() => tree.move(destinationPath, sourcePath))
              : move(sourcePath, destinationPath),
          ),
        remove: ({ path }) =>
          applyWorkspaceChanges.guard(() =>
            readonly
              ? applyWorkspaceChanges.wrap(() =>
                  tree.batch(workspaceToTreeOperation.materialize()),
                )
              : remove(path),
          ),
        "selection change": ([path]) => {
          if (model.isSelecting) return;
          if (path === undefined || Tree.isDirectory(tree.item(path))) return;
          const entry = mapping.of(path);
          if (entry !== undefined) model.fire("open", { id: entry, path });
        },
        "rename refusal": (reason) => console.error(reason),
      }),
    ];

    const initialOperations = workspaceToTreeOperation.materialize();
    if (initialOperations.length > 0)
      applyWorkspaceChanges.wrap(() => tree.batch(initialOperations));

    return () => stop.forEach((end) => end());
  });

  /**
   * A row for `path`, added as a person adds one -- holding `carried`, if
   * given, as what the file is created with. A row the tree declines to
   * draw is a file that will never be created, so what it carried is not
   * kept either way.
   */
  const addRow = (path: Path, upload?: ChosenFile) => {
    if (upload !== undefined) pendingUploads.set(path, upload);
    tree.add(path);
    pendingUploads.delete(path);
  };

  /** A folder's row, added, and the server's answer to its create waited for. See `lastSubmission`. */
  const addFolderAndWait = async (folder: Path) => {
    lastSubmission = undefined;
    tree.add(folder);
    await readLastSettled();
  };

  return { addRow, addFolderAndWait };
};
