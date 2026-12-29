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
import type { contract, Submission, Workspace } from "../wsfs";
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
  /** What the user is looking at is not any of the versions above yet. Never in a snapshot taken with `resolveDirty`. */
  dirty: boolean;
  /**
   * How many runs of this file go with it.
   *
   * On the snapshot rather than counted where it is shown, so the thing
   * that DECIDES what accompanies a question and the thing that displays it
   * read one number.
   */
  executions: number;
  /**
   * The transaction this snapshot submitted for it, if it submitted one: what
   * was on screen was in no version yet, and is in this one.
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
   * Submit every open file whose text on screen no version says yet, whoever
   * typed it, in ONE pass, and record what was submitted.
   *
   * Without it a caller has to check `dirty`, store, and check again --
   * and something typed in between leaves it looping, or worse, describing
   * a state that was never on screen. One pass says: this is what the user
   * had at the moment I asked. Anything typed after belongs to the next
   * snapshot.
   */
  resolveDirty?: boolean;
  /** What the snapshot is for, which is what each of those saves says made it. A pause in the typing, unless it is given. */
  origin?: contract.StatedOrigin;
};

/**
 * Everything this workspace holds, as it stands right now.
 *
 * Taken rather than watched: whoever asks is about to send it somewhere,
 * and what matters is that it describes the moment they asked. `dirty`
 * is the one to read first -- an entry showing it has a version named
 * here that the user has already moved past, so store before sending
 * (`resolveDirty`, which also stores what only others typed).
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
  const snapshot = ({ resolveDirty = false, origin }: SnapshotOptions = {}): Snapshot => {
    // One pass, before anything is read, so every entry below is described
    // as of the same moment.
    const versionsOnScreen = new Map<Id, contract.Version>();
    const storedTransactions = new Map<Id, string>();
    for (const [entry, { sharedText, readonly }] of openFiles) {
      if (sharedText === undefined) continue;
      const { version } = sharedText;
      if (version !== undefined) versionsOnScreen.set(entry, version);
      // Somebody who may only read can save nothing: theirs names the version the file is at.
      if (!resolveDirty || readonly || (!sharedText.dirty && version !== undefined)) continue;
      /**
       * The transaction is known SYNCHRONOUSLY or not at all. A snapshot
       * describes the moment it was asked for, so waiting on the write
       * would describe a later one.
       *
       * A file that is not text any more names a draft: the server can
       * rebuild that as well.
       */
      const transaction = sharedText.send(origin)?.transaction;
      if (transaction === undefined) continue;
      storedTransactions.set(entry, transaction);
      versionsOnScreen.set(entry, transaction);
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
          content: versionsOnScreen.get(entry.id) ?? workspace.shown(entry.id)?.version ?? null,
        },
        open: open !== undefined,
        visible: visibleIds.has(entry.id),
        dirty: open?.sharedText?.dirty === true,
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

/** The version of each open file that says what was on screen, for `workspace.snapshot` to name. */
const collectVersionsOnScreen = (snapshot: Snapshot) =>
  new Map(
    snapshot.entries.flatMap(({ entry, open, versions }) =>
      open && versions.content !== null ? [[entry, versions.content] as const] : [],
    ),
  );

/**
 * What is on screen, stored and then submitted as a snapshot.
 *
 * `snapshot` describes it, `files` are the entries it names, and `submission` is the
 * transaction naming it on the server. What is on screen and in no version is
 * stored first (`resolveDirty`), so the snapshot names that write, which says that it
 * was made for a run or a question (`origin`). Of a file that isn't open,
 * `workspace.snapshot` itself names the version this client shows.
 */
export const submitSnapshot = (
  workspace: Pick<Workspace, "snapshot">,
  takeSnapshot: (options?: SnapshotOptions) => Snapshot,
  origin: "run" | "question",
): { snapshot: Snapshot; files: Id[]; submission: Submission } => {
  const snapshot = takeSnapshot({ resolveDirty: true, origin });
  const files = snapshot.entries.map((one) => one.entry);
  const submission = workspace.snapshot(files, { versionsOnScreen: collectVersionsOnScreen(snapshot) });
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
import type { describeTabsOf, takeASnapshot, takeASnapshotOfNoDocument } from "./snapshot.harness";

declare namespace createSnapshotTaker {
  /**
   * A SNAPSHOT NAMES WHAT WAS ON SCREEN, to the letter, whoever typed it: it is
   * saved first where no version says it yet, and not again where one does.
   * Somebody who may only read can save nothing, so theirs names the file's version.
   */
  export type NamesTheScreen = Table<
    typeof takeASnapshot,
    [
      [args: [{}], expected: { screen: "a\ntheirs\n"; named: "a\ntheirs\n"; saves: 1 }],
      [args: [{ types: true }], expected: { screen: "mine\na\ntheirs\n"; named: "mine\na\ntheirs\n"; saves: 1 }],
      [args: [{ saved: true }], expected: { screen: "a\ntheirs\n"; named: "a\ntheirs\n"; saves: 0 }],
      [args: [{ readonly: true }], expected: { screen: "a\ntheirs\n"; named: "a\n"; saves: 0 }],
    ]
  >;

  /**
   * Also where the screen isn't the file's document: before that is here, and once
   * the file is no text any more, whether or not something was typed since. What was
   * kept then is kept once.
   */
  export type NamesWhatIsNoDocument = Table<
    typeof takeASnapshotOfNoDocument,
    [
      [args: ["the document hasn't come"], expected: { screen: "a\n"; named: "a\n"; saves: 0 }],
      [args: ["bytes were written over it"], expected: { screen: "a\nmine\n"; named: "a\nmine\n"; saves: 0 }],
      [args: ["and then it was typed in"], expected: { screen: "a\nmine\nmore\n"; named: "a\nmine\nmore\n"; saves: 1 }],
    ]
  >;
}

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
