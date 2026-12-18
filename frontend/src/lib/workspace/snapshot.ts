/**
 * What the person is looking at, described: the `Snapshot` a run is recorded
 * against, a question to the tutor is sent with, and a host is handed
 * through `onSnapshot`.
 *
 * `createSnapshotTaker` builds the one function that takes them, over the open
 * files of one workspace (`open-file.svelte.ts`); `submitSnapshot` is the
 * step every sender shares: store what is on screen, then name it on the
 * server. `recording.ts` and `tutor-question.ts` are its two senders.
 * `describeTabs` reads from one what a question says besides: the file in
 * focus, and the ones open in tabs behind.
 */
import type { Submission, Workspace } from "../wsfs";
import type { Id } from "./tree-model";
import type { OpenFile } from "./open-file.svelte";
import type { InView } from "./inview.svelte";
import type { RunHistory } from "./runs.svelte";

/**
 * One entry, as anything about to describe this workspace needs it.
 *
 * All four tokens, not just the content one, because together they are the
 * entry: what it is called, where it lives, whether it is gone, and what is
 * in it. A snapshot naming all four can be rebuilt into the filesystem as
 * it stood -- and it stays rebuildable even if the server later refuses one
 * of those transactions, because what it records is what the user was
 * looking at, which happened whether or not anybody agreed to it.
 */
export type EntrySnapshot = {
  entry: Id;
  path: string;
  name: string;
  versions: {
    name: string;
    parent: string;
    deleted: string;
    content: string | null;
  };
  open: boolean;
  /** On screen right now. Two panels side by side are both on screen. */
  visible: boolean;
  /**
   * What the user is looking at is not any of the versions above yet.
   *
   * True in a snapshot taken with `resolveDirty` only for a file whose room
   * is not open yet, and then `storedTransaction` names the draft its text was kept as.
   */
  dirty: boolean;
  /** How far opening this file's room has got. Diagnostic. */
  stage: string;
  /** Whether this file's editor is being watched for the user's own edits. */
  editsWatched: boolean;
  /** Whether this file's room may write it back right now. Diagnostic. */
  speaks: boolean;
  /**
   * How many runs of this file go with it.
   *
   * On the snapshot rather than counted where it is shown, so the thing
   * that DECIDES what accompanies a question and the thing that displays it
   * read one number.
   */
  executions: number;
  /**
   * The transaction this snapshot submitted for it, if it submitted one.
   *
   * Its content version does not exist yet -- the token above is still the
   * old one -- so this is what names the version the user was actually
   * looking at.
   */
  storedTransaction?: string;
};

export type Snapshot = {
  takenAt: Date;
  entries: EntrySnapshot[];
  /** The subset the user can actually see, which is the useful default. */
  visible: EntrySnapshot[];
};

export type SnapshotOptions = {
  /**
   * Submit every dirty editor first, in ONE pass, and record what was
   * submitted.
   *
   * Without it a caller has to check `dirty`, store, and check again --
   * and something typed in between leaves it looping, or worse, describing
   * a state that was never on screen. One pass says: this is what the user
   * had at the moment I asked. Anything typed after belongs to the next
   * snapshot.
   */
  resolveDirty?: boolean;
};

/**
 * Everything this workspace holds, as it stands right now.
 *
 * Taken rather than watched: whoever asks is about to send it somewhere,
 * and what matters is that it describes the moment they asked. `dirty`
 * is the one to read first -- an entry showing it has a version named
 * here that the user has already moved past, so store before sending.
 */
export const createSnapshotTaker = ({
  workspace,
  openFiles,
  inView,
  runs,
}: {
  workspace: Workspace;
  /** The files open in the dock, by entry. */
  openFiles: ReadonlyMap<Id, OpenFile>;
  /** Which of them are on screen. */
  inView: InView;
  /** How many of each file's runs its terminal shows. */
  runs: RunHistory;
}) => {
  /**
   * Text that could go nowhere else, kept as a draft so a snapshot can name
   * it. Undefined for a file the workspace cannot write -- one just deleted,
   * say.
   */
  const keepAsDraft = (entry: Id, text: string | undefined) => {
    if (text === undefined) return undefined;
    try {
      return workspace.keep(entry, text).transaction;
    } catch {
      return undefined;
    }
  };

  const snapshot = ({ resolveDirty = false }: SnapshotOptions = {}): Snapshot => {
    // One pass, before anything is read, so every entry below is described
    // as of the same moment.
    const storedTransactions = new Map<Id, string>();
    if (resolveDirty)
      for (const [entry, open] of openFiles) {
        const sharedText = open.sharedText;
        if (!sharedText?.dirty) continue;
        /**
         * The transaction is known SYNCHRONOUSLY or not at all. A snapshot
         * describes the moment it was asked for, so waiting on the write
         * would describe a later one.
         *
         * A room that is holding its writes still names one: the draft the
         * text went into. That is the whole point of drafts -- the server
         * can rebuild it, so a snapshot naming it is as portable as one
         * naming a version. Text that went nowhere, because the file's room
         * is not open yet, is kept as a draft here instead, so it is named
         * too; the entry stays dirty, because that text still has to reach
         * the file once the room opens.
         */
        const transaction = sharedText.sendTransaction() ?? keepAsDraft(entry, sharedText.source);
        if (transaction !== undefined) storedTransactions.set(entry, transaction);
      }

    const index = workspace.index();
    // Copied up front: reading the set is what makes a live view of this
    // re-render, and reading it per entry would not happen at all in a
    // workspace that is still empty.
    const visibleIds = new Set(inView.visibleIds);
    const entries: EntrySnapshot[] = [];
    for (const entry of workspace.entries().values()) {
      const path = index.of(entry.id);
      if (path === undefined || entry.type === "folder") continue;
      const open = openFiles.get(entry.id);
      entries.push({
        entry: entry.id,
        path,
        name: entry.name,
        versions: {
          name: entry.name_version,
          parent: entry.parent_version,
          deleted: entry.deleted_version,
          content: entry.content_version ?? null,
        },
        open: open !== undefined,
        visible: visibleIds.has(entry.id),
        dirty: open?.sharedText?.dirty === true,
        stage: open?.sharedText?.rooms?.get(entry.id)?.openStage ?? "no room",
        editsWatched: open?.sharedText?.userEdits !== undefined,
        speaks: open?.sharedText?.rooms?.get(entry.id)?.speaks === true,
        /** What the panel is SHOWING, not what the file has run. A student
         *  who has asked for the latest run only is telling the tutor which
         *  runs they mean, and the count beside the attachment has to be the
         *  same number the terminal is drawing. See `runs.svelte.ts`. */
        executions: runs.selectShown(open?.sharedText?.executions ?? []).length,
        ...(storedTransactions.has(entry.id) ? { storedTransaction: storedTransactions.get(entry.id) } : {}),
      });
    }
    return {
      takenAt: new Date(),
      entries,
      visible: entries.filter((entry) => entry.visible),
    };
  };
  return snapshot;
};

/** Each entry's write a snapshot sent, for `workspace.snapshot` to name. */
const collectStoredWrites = (snapshot: Snapshot) =>
  new Map(
    snapshot.entries.flatMap((one) =>
      one.storedTransaction === undefined ? [] : [[one.entry, one.storedTransaction] as const],
    ),
  );

/**
 * What is on screen, stored and then submitted as a snapshot.
 *
 * `snapshot` describes it, `files` are the entries it names, and `submission` is the
 * transaction naming it on the server. Unsaved typing is stored first
 * (`resolveDirty`), so the snapshot names that write -- a version, or the
 * draft the text went into if it could not be shared. Writes already on
 * their way are named by `workspace.snapshot` itself.
 */
export const submitSnapshot = (
  workspace: Pick<Workspace, "snapshot">,
  takeSnapshot: (options?: SnapshotOptions) => Snapshot,
): { snapshot: Snapshot; files: Id[]; submission: Submission } => {
  const snapshot = takeSnapshot({ resolveDirty: true });
  const files = snapshot.entries.map((one) => one.entry);
  const submission = workspace.snapshot(files, { storedTransactions: collectStoredWrites(snapshot) });
  return { snapshot, files, submission };
};

/**
 * WHERE THEY ARE, besides what is on screen: the path of the file in focus
 * (the dock's active panel), and the paths open in tabs behind the ones on
 * screen. Named only: the tutor reads one if it needs it.
 */
export const describeTabs = (
  entries: readonly Pick<EntrySnapshot, "entry" | "path" | "open" | "visible">[],
  focusedEntry: Id | undefined,
): { focusedPath?: string; backgroundTabPaths: string[] } => ({
  focusedPath: entries.find((one) => one.entry === focusedEntry)?.path,
  backgroundTabPaths: entries.filter((one) => one.open && !one.visible).map((one) => one.path),
});

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `snapshot.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { describeTabsOf } from "./snapshot.harness";

declare namespace describeTabs {
  /**
   * The file in focus by its path, a board or a document included; the
   * files open but not on screen; nothing in focus when no panel is active.
   */
  export type Tabs = Table<
    typeof describeTabsOf,
    [
      [
        args: [focused: "b", entries: [["a", "main.py", "on screen"], ["b", "deck.cards", "on screen"], ["c", "notes.md", "behind"], ["d", "data.csv", "closed"]]],
        expected: { focusedPath: "deck.cards"; backgroundTabPaths: ["notes.md"] },
      ],
      [
        args: [focused: null, entries: [["a", "main.py", "behind"], ["c", "notes.md", "behind"]]],
        expected: { focusedPath: null; backgroundTabPaths: ["main.py", "notes.md"] },
      ],
      [args: [focused: "gone", entries: [["a", "main.py", "on screen"]]], expected: { focusedPath: null; backgroundTabPaths: [] }],
    ]
  >;
}
