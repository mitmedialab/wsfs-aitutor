/**
 * The dock's tabs, one per open file, and the `OpenFile` each holds.
 *
 * `open` puts a file in a tab of its own, or brings its tab forward, and
 * makes the `OpenFile` (`open-file.svelte.ts`) that everything else in the
 * workspace reads; `keepInStep` keeps the tabs, the tree and the open files
 * in step after that -- a tab activated, opened or closed, a file renamed or
 * removed -- and tells the add-ons each. What a tab draws is
 * `FileView.svelte`.
 */
import type { ComponentProps } from "svelte";
import type { ViewAPI } from "../dockview";
import type { Workspace } from "../wsfs";
import * as unsaved from "../wsfs/unsaved";
import type { Events, WorkspaceEvents } from "../addons";
import type FileView from "./FileView.svelte";
import type { Id, Model as FileTreeModel } from "./tree-model";
import type { InView } from "./inview.svelte";
import type { Maximization } from "./maximized.svelte";
import { OpenFile, type EditorHooks } from "./open-file.svelte";
import { nameOf } from "./paths";
import type { Rooms } from "./rooms";
import type { Snapshot, SnapshotOptions } from "./snapshot";

/** The dock, as a workspace fills it: every panel is a `FileView`. */
export type TabsAPI = ViewAPI<"dock", { file: typeof FileView }>;

/** What a file's panel is handed besides the file itself. */
export type FileParams = Omit<ComponentProps<typeof FileView>["params"], "openFile">;

/** The tabs of one workspace's dock: `open` puts a file in one, `keepInStep` keeps them in step. */
export const fileTabs = ({
  tabsAPI,
  tree,
  workspace,
  rooms,
  openFiles,
  inView,
  maximization,
  snapshot,
  events,
  reportAction,
  pathOf,
  editorProps,
  readOnly,
  oneFileAtATime,
  params,
  onFileDeleted,
}: {
  tabsAPI: TabsAPI;
  /** The file tree, which opens files here and is told which tab is active. */
  tree: FileTreeModel;
  workspace: Workspace;
  /** The rooms every open file's text is shared through. */
  rooms: Rooms;
  /** Filled here, one per tab, by entry; read by everything else. */
  openFiles: Map<Id, OpenFile>;
  /** Which tabs are on screen, told of each as it opens and closes. */
  inView: InView;
  /** Undone when the last tab closes. See `Maximization`. */
  maximization: Maximization;
  snapshot: (options?: SnapshotOptions) => Snapshot;
  /** What the add-ons hear: `fileOpen`, from here. */
  events: Events<WorkspaceEvents>;
  /** Said to the add-ons as `action`. */
  reportAction: (kind: string, what?: Record<string, unknown>) => void;
  /** Where an entry is now, for the add-ons, which know files by path. */
  pathOf: (entry: Id) => string;
  /** What every open file's editor is wired with. */
  editorProps: EditorHooks;
  /** Whether the file at `path` opens read-only, asked as it opens. */
  readOnly: (path: string) => boolean;
  /** Whether opening a file closes the others, asked as it opens. */
  oneFileAtATime: () => boolean;
  /** The rest of a file's panel params, for the tab of entry `id`. */
  params: (id: Id) => FileParams;
  /** An open file was deleted, and not in this tree: its tab has just closed under whoever was in it. */
  onFileDeleted?: (entry: FileTreeModel.Entry) => void;
}) => {
  const openInProgress = new Set<Id>();

  const tab = (idOrEntry: FileTreeModel.Entry | FileTreeModel.Entry["id"]) =>
    tabsAPI.getPanel(
      typeof idOrEntry === "string" ? idOrEntry : idOrEntry.id,
    );

  /**
   * Close every file but this one. See `oneFileAtATime`.
   *
   * Nothing is disposed here: `onDidRemovePanel` is what keeps what was
   * typed and lets the room go, and it runs for a panel closed from here
   * exactly as it does for one closed by its own tab.
   */
  const onlyKeep = (id: Id) => {
    for (const panel of [...tabsAPI.panels])
      if (panel.id !== id) panel.api.close();
  };

  /**
   * Open `entry` in a tab of its own, or bring its tab forward. A second
   * call while the first is still opening does nothing.
   */
  const open = async (entry: FileTreeModel.Entry) => {
    const panel = tab(entry);
    /**
     * Not where it is in front already. The tree asks again whenever its
     * selection is made anew, a rename by somebody else included, and
     * bringing a tab forward puts its element into the page again, which
     * takes the keyboard from whoever is typing in it.
     */
    if (panel) return panel.api.isActive ? undefined : panel.api.setActive();
    const { id, path } = entry;
    if (openInProgress.has(id)) return;
    openInProgress.add(id);
    try {
      const title = nameOf(path);
      const openFile = new OpenFile(
        entry,
        rooms,
        editorProps,
        workspace,
        readOnly(path),
      );
      openFiles.set(id, openFile);
      await tabsAPI.addComponentPanel(
        "file",
        { openFile, ...params(id) },
        { id, title },
      );
      /**
       * AFTER the new panel is up, not before.
       *
       * Closing first would leave the dock empty for as long as opening
       * takes, and -- worse -- would race two fast clicks: the file
       * being closed for is not added yet, so the one already on its
       * way in survives and there are two after all. Closing whatever
       * is not the panel just added is the same instruction written so
       * that arriving in either order gives the same answer.
       */
      if (oneFileAtATime()) onlyKeep(id);
    } finally {
      // However it went. Left set, a file that has been opened once can
      // never be opened again -- and closing its panel is exactly when
      // somebody tries.
      openInProgress.delete(id);
    }
  };

  /**
   * Keep the tabs, the tree and the open files in step from now on; returns
   * what stops it, and what puts every open file away.
   */
  const keepInStep = (): ({ dispose(): void } | (() => void))[] => {
    /**
     * Which files the person can actually see, as a list of paths.
     *
     * Read off the same snapshot everything else reads, so "visible" means
     * here what it means everywhere else -- dockview shows one panel per
     * GROUP, so two groups side by side are two visible files.
     */
    const onScreen = () => snapshot().visible.map((one) => one.path);

    return [
      () => (
        openFiles.forEach((open) => open.sharedText?.dispose()),
        /* Whatever is left claiming the prompt is claiming it for files that
           no longer exist. */
        unsaved.forgetAll()
      ),
      tabsAPI.onDidActivePanelChange(({ panel }) => {
        tree.select(panel?.id);
        reportAction("panel active", { entry: panel?.id, visible: onScreen() });
      }),
      tabsAPI.onDidAddPanel((panel) => {
        inView.watch(panel);
        reportAction("panel opened", { entry: panel.id, visible: onScreen() });
        events.say("fileOpen", { entry: panel.id, path: pathOf(panel.id) });
      }),
      tabsAPI.onDidRemovePanel((panel) => {
        tree.deselect(panel.id);
        inView.forget(panel.id);
        reportAction("panel closed", { entry: panel.id, visible: onScreen() });
        // Closing is the last chance to keep what was typed, and letting the
        // file go is what makes reopening it start clean rather than resume.
        openFiles.get(panel.id)?.sharedText?.dispose();
        openFiles.delete(panel.id);
        /**
         * NOTHING LEFT TO GIVE THE WORKSPACE TO.
         *
         * Both ways out of maximized live on an open file -- its tab and its
         * toolbar -- so closing the last one while maximized leaves a person
         * looking at an empty dock with no tree to open a file from and no
         * control anywhere that would bring it back. Closing the last file is
         * the one case where this undoes itself.
         */
        if (maximization.on && tabsAPI.panels.length === 0) maximization.toggle();
      }),
      tree.subscribe({
        open,
        rename: ({ id, path }) => {
          openFiles.get(id)?.move(path);
          const panel = tab(id);
          if (panel === undefined) return;
          panel.api.updateParameters({ workspace, path });
          panel.api.setTitle(nameOf(path));
        },
        removal: (entry, isOwn) => {
          const { id } = entry;
          const panel = tab(id);
          panel?.api.close();
          if (panel && !isOwn) onFileDeleted?.(entry);
          openFiles.get(id)?.sharedText?.dispose();
          openFiles.delete(id);
        },
      }),
    ];
  };

  return { open, keepInStep };
};
