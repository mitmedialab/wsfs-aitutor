<!--
  @component
  The whole workspace: a dock of files, the file tree, the terminal that runs
  them, and the tutor, over one open `Workspace`.

  Each open text file is bound to a shared document (a room), so what is
  typed reaches the file and everybody else with it open. Runs are recorded
  against a snapshot of what was on screen, and announced on `model` as
  `execution`. Most hosts want `shell/WorkspacePane.svelte`, which wraps this
  with the notices that belong above it.

  This component lays out the panels and wires the parts together; each part
  is a module beside it. The dock: `Documents.svelte`, and its tabs,
  `tabs.ts`. One open file and its editor's text: `open-file.svelte.ts`.
  What is on screen, described: `snapshot.ts`. Runs recorded:
  `recording.ts`. Questions to the tutor: `tutor-question.ts`. Writes to
  open files: `override.ts`. Kernels: `kernels.ts`. What add-ons and the
  tutor's tools may do: `handles.ts`. What the person is doing:
  `activity.ts`. Keeping typing as the page goes: `leaving.ts`.

  ```svelte
  <Workspace {workspace} {enter} model={new Model()} />
  ```
-->
<script lang="ts" module>
  /*
   * What this component's importers have always found here, now made in the
   * modules beside it.
   */
  export { OpenFile, SharedTextFile } from "./open-file.svelte";
  export type { EditorHooks, Execution, NonModelEditorProps } from "./open-file.svelte";
  export type { EntrySnapshot, Snapshot, SnapshotOptions } from "./snapshot";
  export type { CppRunner, KernelPool } from "./kernels";
  export type { AsideHandle } from "./handles";
  export { Model } from "./recording";

  /**
   * Whether the documents have been given the whole workspace -- see
   * `maximized.svelte.ts`. Its own module so it can be made (and tested)
   * without loading everything this component does.
   */
  export { Maximization } from "./maximized.svelte";

  /**
   * What a person is shown of a workspace: everything (`full`), one file
   * beside the tutor (`file_and_chat`, the file at `file`), or the tutor
   * alone (`chat`). An activity's settings choose it; the workspace's load
   * says which (`layout`, `layout_file`). `file`, the one file alone, is
   * `file_and_chat` for somebody with no tutor: no setting names it, and the
   * server answers it.
   */
  export type Layout = { kind: "full" | "file" | "file_and_chat" | "chat"; file?: string | null };
</script>

<script lang="ts">
  import {
    GridView,
    Orientation,
    type PanelProps,
    themes,
    type ViewAPI,
  } from "../dockview";
  import "../dockview/styles/dockview.css";
  import { LayoutPriority } from "dockview";
  import FileTree, { Model as FileTreeModel, type Id } from "./FileTree.svelte";
  import { Maximization } from "./maximized.svelte";
  import { appearance } from "./appearance.svelte";
  import FileView from "./FileView.svelte";
  import Documents from "./Documents.svelte";
  import { onDestroy } from "svelte";
  import { Editor } from "../editors/code";
  import { defaultIndexURL } from "../kernels/python/pyodide/index-url";
  import { provider, type Workspace } from "../wsfs";
  import FolderTree from "@lucide/svelte/icons/folder-tree";
  import type { Enter } from "./room.svelte";
  import { Rooms } from "./rooms";
  import { persist } from "./collaborator";
  import { InView } from "./inview.svelte";
  import PanelHeading from "./shell/PanelHeading.svelte";
  import TextSizeSlider from "./shell/TextSizeSlider.svelte";
  import { TextSizes } from "./textsize.svelte";
  import { RunHistory } from "./runs.svelte";
  import Assistant, { type ChatText } from "../tutor/Assistant.svelte";
  import { consent, type Changes } from "../tutor/consent.svelte";
  import { ThinkingLevels } from "../tutor/thinking.svelte";
  import { Conversation } from "../tutor/conversation.svelte";
  import { code } from "../tutor/code.svelte";
  import type { Outcome } from "./Runner.svelte";
  import { Events, type WorkspaceAddOn, type WorkspaceEvents, type WorkspaceHandle } from "../addons";
  import { cleaner } from "./utils";
  import type { EditorHooks, NonModelEditorProps, OpenFile } from "./open-file.svelte";
  import { createSnapshotTaker, type Snapshot, type SnapshotOptions } from "./snapshot";
  import { openFilesOverride } from "./override";
  import { cppRunnerFor, kernelPoolFor } from "./kernels";
  import { addonHandle, codeHands, createReach } from "./handles";
  import { createGoingRuns } from "./going-runs";
  import { createRunRecorder, type Model } from "./recording";
  import { createTutorAsker } from "./tutor-question";
  import { keepOnLeaving } from "./leaving";
  import { fileTabs } from "./tabs";
  import { Activity } from "./activity";
  import { bringBack } from "./deleted";

  let {
    model,
    workspace,
    enter,
    onEditor,
    onSnapshot,
    onFileDeleted,
    onKeptInHistory,
    oneFileAtATime = false,
    layout = { kind: "full" },
    tutor = true,
    chat,
    tutorModel,
    tutorChanges,
    tutorThinking,
    readonly = false,
    addons = [],
  }: {
    /** Where this workspace announces runs. See {@link Model}. */
    model: Model;
    /** The open workspace, from `connect`. */
    workspace: Workspace;
    /**
     * How a room joins the shared document: the collaboration service, as
     * the host chose it (`collaboration/liveblocks.ts` today).
     *
     * `Provider` is this codebase's own type, not any service's, so the
     * service is swapped by handing in a different `Enter` -- and a test
     * that wants to say "given a room reaching nobody" answers the
     * provider's questions itself.
     */
    enter: Enter;
    /** Every editor as it mounts -- for type tracking later, and for a test
     *  that wants to drive one the way a person does. */
    onEditor?: NonModelEditorProps["onEditor"];
    /** Handed the snapshot taker once there is one, for anything outside
     *  this component that needs to describe what the user is looking at. */
    onSnapshot?: (take: (options?: SnapshotOptions) => Snapshot) => void;
    /**
     * Told of an open file deleted anywhere but in this page's file list, by
     * anybody: its tab closes, and somebody may have been typing
     * in it. Said by the page, in its own way. `bringBack` brings it back and
     * opens it again; it throws if the server won't, or can't be reached.
     */
    onFileDeleted?: (entry: FileTreeModel.Entry & { bringBack: () => Promise<void> }) => void;
    /** Told when what an open file said here could not be saved to it, and is in its author's history (`Rooms.goOnIn`). */
    onKeptInHistory?: () => void;
    /**
     * One file open at a time: opening a second closes the first.
     *
     * OFF BY DEFAULT, because a workspace where two files sit side by side is
     * the ordinary one.
     *
     * ON, it makes "what the student was looking at" a question with one
     * answer: anything that reads the FIRST visible file reads the program
     * the student was working on, rather than a coin toss between two panels.
     */
    oneFileAtATime?: boolean;
    /**
     * What the person is shown, as the activity's settings say
     * (`layout` in `/activity/settings.json`): `full`, the file list, the
     * open files and the tutor; `file_and_chat`, the one file `file` (a
     * path in the workspace) beside the tutor, with no file list; `file`,
     * that file alone; `chat`, the tutor alone.
     *
     * HIDDEN, NOT LEFT OUT. The panels are made as always and the ones this
     * layout does not show are hidden, so everything that reaches files
     * through them (the tutor's tools, the add-ons) works the same in each.
     * What the tutor may change is the server's to limit, and it does
     * (`backend/llms/tutor/workspace.py`, `only_edits`).
     */
    layout?: Layout;
    /**
     * Whether this person has the tutor here, as the server says: false
     * for somebody a guest link let in from outside the course, whom the
     * tutor does not answer (`backend/routes/tutor_settings.py`, `answers`).
     *
     * LEFT OUT, NOT HIDDEN. False, there is no tutor's panel at all: no
     * chat, no "Edits on" switch, no thinking control. The dock takes its
     * room, and the server has already answered the layout without it. An
     * add-on's own panel (`aside`) is still drawn there.
     */
    tutor?: boolean;
    /** What the chat says before anything is asked. See `Assistant.svelte`. */
    chat?: ChatText;
    /**
     * Which model answers questions here, by the name its provider gives it.
     *
     * `tutorModel` and not `model`, which is taken -- by this component's own
     * `Model`, the dock's state. Two unrelated things called the same word in
     * one prop list is how a caller ends up handing the editor layout to the
     * tutor, so this one says which model it means.
     *
     * UNDEFINED IS THE ORDINARY CASE and means the server's default. It is
     * carried rather than chosen here: which model a sitting runs is a host's
     * decision, and this component knows about files and panels and has never
     * heard of a provider. The
     * server refuses a name it does not offer, so a bad one is a failed
     * question rather than a silently different answer.
     */
    tutorModel?: string;
    /**
     * Which thinking levels this workspace may offer, least first.
     *
     * THE OPTIONS, NOT A SETTING. Which levels exist is a fact about
     * `tutorModel` -- no two models offer the same set, and one of them cannot
     * be told to stop thinking at all -- so it is settled on the server and
     * handed down with the model it belongs to. The person picks from these;
     * the first is where the slider opens, which is the fastest the model has.
     *
     * THE PAIR HAS TO AGREE. These are the levels of THAT model, so a caller
     * overriding one should override the other -- see the `?model=` and
     * `?thinking=` parameters on the route, which exist together for exactly
     * that reason. A level this model does not have is refused by the server
     * rather than quietly answered differently.
     *
     * Undefined or empty draws no control at all, and questions go at the
     * model's own default -- which is what every workspace did before any of
     * this existed.
     */
    tutorThinking?: string[];
    /**
     * What the tutor may do with the student's work here, as the server
     * resolved it from the activity's and the course's tutor settings:
     * `never`, `offer` (always a card) or `offer_or_apply` (a card, or made
     * at once if the student chose so). Undefined is the server's default,
     * `offer_or_apply`. See `tutor/consent.svelte.ts`.
     *
     * THE SERVER ALREADY ACTS ON IT -- a tutor that may change nothing is
     * not offered the tools to -- so what it decides here is only whether
     * the student's switch counts and is drawn.
     */
    tutorChanges?: Changes;
    /**
     * Nothing can be changed: every editor is read-only, and the tree offers
     * no create, rename, delete or upload.
     */
    readonly?: boolean;
    /**
     * Experiments beside the workspace, each handed a `WorkspaceHandle` once
     * it is ready: see `lib/addons` and `ADDONS.md`. None is the ordinary
     * case, and then nothing here behaves any differently.
     */
    addons?: WorkspaceAddOn[];
  } = $props();

  /**
   * A host's own panel, drawn where the assistant would be: the first
   * add-on's that has one. For an activity that runs its own conversation:
   * the assistant is not shown, and the file tree is fixed -- nothing can be
   * created, renamed, deleted, uploaded or downloaded.
   */
  const aside = $derived(addons.find((addon) => addon.aside)?.aside);

  let asideHandle = $state.raw<WorkspaceHandle>();

  /** What the add-ons hear. See `activity.ts`, `reportRunEnd` and `tabs.ts`. */
  const events = new Events<WorkspaceEvents>();

  const chrome = $derived(themes[appearance.theme].className);

  /**
   * How big the text in each panel is, and it is remembered.
   *
   * Held here rather than inside the panels because the dock builds and
   * discards them -- a file view is made when a tab opens and gone when it
   * shuts -- and a size that went with the tab would be a size somebody set
   * for the last file. See `textsize.svelte.ts`.
   */
  const textSizes = new TextSizes();

  /**
   * How much of a file's run history its terminal shows -- ONE answer for the
   * whole workspace, and remembered between visits. Held here for the same
   * reason the text sizes are: the panels that read it are built and thrown
   * away as tabs open and close. See `runs.svelte.ts`.
   */
  const runs = new RunHistory();

  /**
   * Whether the documents have been given the whole workspace, shared between
   * every open file's toolbar and every one of their tabs. See `Maximization`.
   */
  const maximization = new Maximization();

  const conversation = new Conversation();

  /**
   * How hard the tutor is asked to think, and what this model allows.
   *
   * Held here for the same reason the text sizes are: the panel that draws it
   * is built and thrown away as the dock rearranges, and a choice that went
   * with the panel would be a choice somebody made about a panel that is gone.
   */
  const thinking = new ThinkingLevels();

  /**
   * NO REQUEST HERE, and that is the point of the prop.
   *
   * This used to ask the server which levels the model had, which bought a
   * round trip, a loading state and a control that could not be drawn until
   * it landed -- all for a fact settled before the page was ever opened. Now
   * it arrives with the workspace and only has to be read.
   *
   * READ HERE RATHER THAN HANDED TO THE CONSTRUCTOR ABOVE, which would take a
   * copy of whatever the prop happened to be at the moment this component was
   * built and never look again. That is right today by luck -- the route has
   * the levels before it renders this -- and wrong the first time anything
   * sets them later.
   */
  $effect(() => thinking.setLevels(tutorThinking ?? []));

  /** The same, for whether changes may be made without asking. */
  $effect(() => {
    consent.changes = tutorChanges ?? "offer_or_apply";
  });

  /**
   * What the person does, said to the add-ons as `action`: the named doors
   * below call `reportAction`, and a plain click, key or scroll anywhere in the
   * shell is heard here. See `activity.ts`.
   */
  const activity = new Activity(events);
  const reportAction = activity.reportAction;

  let shell = $state<HTMLElement | undefined>(undefined);

  $effect(() => {
    const on = shell;
    if (on === undefined) return;
    return activity.listen(on);
  });

  const snippets = { explorer, dock, assistant };
  const tabs = { file: FileView };
  type Grid = ViewAPI<"grid", typeof snippets>;

  const cleanup = cleaner();

  const onAPI = async (api: Grid) => {
    cleanup();

    // A host's own panel (see `aside`) owns the file list, and the workspace
    // may not be carried off as a copy -- nor while an add-on says so.
    const tree = new FileTreeModel(workspace, {
      readonly: readonly || aside !== undefined,
      downloadable: addons.every((addon) => (addon.downloadable ?? addon.aside === undefined)),
    });

    /**
     * One registry for the whole workspace, and therefore ONE subscription to
     * the stream feeding every room. A room that subscribed for itself would
     * have to be open before it could hear anything -- which is exactly the
     * case `Rooms.open` catches up on (`rooms.ts`), and would leave every file that
     * was ever closed and reopened quietly behind.
     */
    const rooms = new Rooms(
      workspace,
      enter,
      persist,
      readonly,
      () => onKeptInHistory?.(),
    );

    const openFiles = new Map<Id, OpenFile>();
    const inView = new InView();
    cleanup.add(inView, () => rooms.dispose());

    /** What the person is looking at, as of the moment it is asked. See `snapshot.ts`. */
    const snapshot = createSnapshotTaker({ workspace, openFiles, inView, runs });

    type TabsAPI = ViewAPI<"dock", typeof tabs>;
    let _tabsAPI: TabsAPI | undefined = undefined;

    const dock = await api.addSnippetPanel(
      "dock",
      { onready: (api) => (_tabsAPI = api) },
      {
        priority: LayoutPriority.High,
      },
    );

    /**
     * Bumped on every change to the workspace, and read below, so the list
     * is worked out again when one happens. What is on screen is reactive;
     * the workspace's index is not, and a file opened the moment it appears
     * -- an upload still on its way -- is on screen before it is in the
     * index, so it would be left out until something else moved.
     */
    let workspaceChanges = $state(0);
    cleanup.add(workspace.watch(() => workspaceChanges++));

    /** What the assistant panel lists as going with the next question: every file on screen. */
    const listFilesOnScreen = () => {
      void workspaceChanges;
      const current = snapshot();
      return current.visible.map(({ entry, path, executions }) => ({
        entry,
        path,
        executions,
      }));
    };

    /**
     * The side panels' widths, as shares of the workspace's own, between
     * their least and their most: a workspace in a narrow window, or in the
     * admin page's frame, leaves the file in the middle room to be read. On a
     * desktop window both are at their most, as they always were.
     */
    const across = shell?.clientWidth ?? 0;
    const share = (part: number, least: number, most: number) =>
      across > 0 ? Math.min(most, Math.max(least, Math.round(across * part))) : most;

    /**
     * The tutor's panel, or a host's own in its place (`aside`), or nothing
     * at all for somebody with no tutor: the dock, of high priority, then
     * takes the width, with no gap where the panel would have been.
     */
    const beside = tutor || aside !== undefined;

    const [explorer, assistant] = await Promise.all([
      api.addSnippetPanel(
        "explorer",
        { model: tree },
        {
          size: share(0.2, 150, 260),
          minimumWidth: 170,
          maximumWidth: 520,
          position: { direction: "left", referencePanel: dock.reference },
        },
      ),
      beside
        ? api.addSnippetPanel(
            "assistant",
            {
              snapshot,
              /** Lazy for the same reason `ask` below is. */
              filesOnScreen: () => listFilesOnScreen(),
              conversation,
              /**
               * Lazy on purpose: the panel exists before the function that
               * answers it does, and a person cannot click faster than the rest
               * of this setup runs.
               */
              ask: (text: string) => void askTheTutor(text),
              /**
               * The chat box counts as working too. Idleness is about a PERSON,
               * not about a pane, so somebody composing a long question to the
               * tutor is not idle -- and used to be told so after three minutes.
               *
               * The LENGTH is said and the text is not: what a student is
               * drafting to a tutor is theirs until they send it.
               */
              reportTyping: (length: number) => reportAction("prompt typing", { length }),
            },
            {
              /* A host's own panel gets more room than the assistant. */
              size: aside ? 420 : share(0.26, 280, 340),
              minimumWidth: 200,
              /* Alone on the page (the `chat` layout), it takes the whole width. */
              ...(layout.kind === "chat" ? {} : { maximumWidth: 640 }),
              position: { direction: "right", referencePanel: dock.reference },
            },
          )
        : undefined,
    ]);

    if (_tabsAPI === undefined)
      throw new Error("Tabs API did not initialize in time");

    const tabsAPI: TabsAPI = _tabsAPI!;

    /** Maximizing hides the tree and the tutor. See `Maximization.over`. */
    const sidePanels = [
      ...(layout.kind === "full" ? [explorer.panel.api] : []),
      ...(assistant ? [assistant.panel.api] : []),
    ];
    cleanup.add(maximization.over(sidePanels, tabsAPI));
    if (layout.kind !== "full") explorer.panel.api.setVisible(false);
    /* The tutor alone; with no tutor, the server never answers `chat`, and the files stay. */
    if (layout.kind === "chat" && assistant) dock.panel.api.setVisible(false);

    /** Reads and writes of a file somebody has open go through its room. See `override.ts`. */
    const override = openFilesOverride({ mapping: tree.mapping, openFiles });

    Editor.provideFiles(provider(workspace, override), { searchRoot: "" });
    /** The packages the kernel installs, typed for the editor from the same index. See `packages.ts`. */
    Editor.providePackages(defaultIndexURL);

    /**
     * The transcript is the SERVER's, so the panel reads it back rather than
     * starting empty every time somebody opens the workspace. Entries are
     * named here because only this side knows where a file lives.
     */
    /**
     * Asked FRESH each time rather than closing over one index.
     *
     * `index` here used to name the local inside the snapshot builder, which
     * is a different scope -- so this threw `index is not defined` the moment
     * it was called, which is when a turn with a file attached to it is drawn.
     * The throw was caught by the read around it, so the whole transcript came
     * back as nothing and the panel opened empty on every reload.
     *
     * Fresh is also the right answer: a file can be renamed or moved between
     * a question being asked and it being read back, and what a person wants
     * to see is where the file is NOW.
     */
    conversation.attach(
      workspace,
      (entry) => workspace.index().of(entry) ?? entry,
    );

    onSnapshot?.(snapshot);

    /**
     * Files reached by path, for the add-ons and the tutor's tools. Opening
     * one goes through `openEntry`, below.
     */
    const reach = createReach({ snapshot, openFiles, openEntry: (entry) => openEntry(entry) });

    /**
     * WHAT AN ADD-ON IS HANDED, and its panel (`aside`) too. It asks the
     * tutor and runs kernels that are made below, by the time it is called.
     */
    const handle = addonHandle({
      workspace,
      snapshot,
      openFiles,
      reach,
      events,
      askTheTutor: (text, extra) => askTheTutor(text, extra),
      kernels: () => kernelPool,
    });
    asideHandle = handle;

    /** What the tutor's code tools may do here, for as long as this is open. See `handles.ts`. */
    cleanup.add(
      code.register(
        codeHands({
          workspace,
          snapshot,
          openFiles,
          reach,
          reportAction,
          limits: () => ({ readonly, aside: aside !== undefined, addons }),
        }),
      ),
    );

    const kernelPool = kernelPoolFor(workspace, override);
    const cppRunner = cppRunnerFor(workspace, override);

    /**
     * A run, finished, as its terminal reports it: said to the add-ons as
     * `runEnd`, the one place to hear how each run ended -- `action` hears that
     * it started.
     */
    const reportRunEnd = (entry: Id, outcome: Outcome) =>
      events.say("runEnd", { entry, path: pathOf(entry), ...outcome });

    /** Where an entry is now, for the add-ons, which know files by path. */
    const pathOf = (entry: Id) => openFiles.get(entry)?.path ?? workspace.index().of(entry) ?? "";

    /** What the runs still going have printed, kept should this page go first. See `going-runs.ts`. */
    const goingRuns = createGoingRuns(workspace);

    /** A run, recorded against what was on screen as it started. See `recording.ts`. */
    const onCodeExecution = createRunRecorder({ workspace, snapshot, openFiles, goingRuns, model, reportAction });

    /** A question, sent with what the person is looking at. See `tutor-question.ts`. */
    const askTheTutor = createTutorAsker({
      workspace,
      snapshot,
      openFiles,
      runs,
      conversation,
      reportAction,
      settings: () => ({ model: tutorModel, thinking: thinking.level }),
      /** The dock's active panel: the file the person last worked in. */
      focusedEntry: () => tabsAPI.activePanel?.id,
    });

    const editorProps: EditorHooks = {
      onEditor,
      /** Typing is acting. */
      onUserEdit: activity.reportEdit,
    };

    /**
     * The dock's tabs, one per open file: `openEntry` puts a file in one.
     * See `tabs.ts`.
     */
    const dockTabs = fileTabs({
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
      readOnly: (path) => readonly || addons.some((addon) => addon.readonly?.(path) === true),
      oneFileAtATime: () => oneFileAtATime,
      params: (id) => ({
        kernelPool,
        cppRunner,
        workspace,
        openPath: (path: string) => {
          const entry = snapshot().entries.find((one) => one.path === path);
          if (entry) void openEntry({ id: entry.entry, path });
          return entry !== undefined;
        },
        textSize: textSizes.documents,
        runs,
        maximization,
        onRunEnd: (outcome: Outcome) => reportRunEnd(id, outcome),
        onRun: onCodeExecution,
      }),
      onFileDeleted: ({ id, path }) =>
        onFileDeleted?.({
          id,
          path,
          bringBack: async () => {
            const now = await bringBack(workspace, id);
            if (now !== undefined) await openEntry({ id, path: now });
          },
        }),
    });
    const openEntry = dockTabs.open;

    /** Go-to-definition into another file lands in a tab like a tree click. */
    cleanup.add(
      Editor.provideOpener((path) => {
        const entry = snapshot().entries.find((one) => one.path === path);
        if (entry) return openEntry({ id: entry.entry, path });
      }),
    );

    /** Leaving the page, or hiding it, keeps what was typed. See `leaving.ts`. */
    cleanup.add(keepOnLeaving(openFiles, goingRuns.leave));

    cleanup.add(...dockTabs.keepInStep());

    /**
     * The one file this layout shows, open from the start: as soon as the
     * workspace's index holds it, which may be after this runs.
     */
    if ((layout.kind === "file_and_chat" || layout.kind === "file") && layout.file) {
      const path = layout.file;
      const openLayoutFile = () => {
        const entry = workspace.index().at(path);
        if (entry) void openEntry({ id: entry.id, path });
        return entry !== undefined;
      };
      if (!openLayoutFile()) {
        const stop = workspace.watch(() => {
          if (openLayoutFile()) stop();
        });
        cleanup.add(stop);
      }
    }

    /**
     * THE ADD-ONS, LAST: everything their handle reaches is in place by now.
     * One that fails to attach, or to detach, is reported and left out; it
     * does not take the workspace with it.
     */
    for (const addon of addons)
      try {
        const detach = addon.attach(handle);
        cleanup.add(() => {
          try {
            detach();
          } catch (reason) {
            console.error("An add-on failed to detach", reason);
          }
        });
      } catch (reason) {
        console.error("An add-on failed to attach", reason);
      }
  };

  onDestroy(() => {
    cleanup();
    conversation.dispose();
  });
</script>

{#snippet explorer({
  params: { model },
}: PanelProps<"grid", { model: FileTreeModel }>)}
  <section
    class="bg-sidebar grid h-full min-h-0 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] border-r"
    data-region="explorer"
    data-text-scale
    style:--wsfs-text-scale={textSizes.explorer.scale}
  >
    <PanelHeading label="Explorer" icon={FolderTree}>
      {#snippet controls()}
        <TextSizeSlider size={textSizes.explorer} label="Explorer text size" />
      {/snippet}
    </PanelHeading>
    <FileTree {model} />
  </section>
{/snippet}

{#snippet dock({
  params: { onready },
}: PanelProps<
  "grid",
  { onready: (api: ViewAPI<"dock", typeof tabs>) => void }
>)}
  <Documents components={tabs} {maximization} {onready} />
{/snippet}

{#snippet assistant({
  params: { snapshot, filesOnScreen, conversation, ask, reportTyping },
}: PanelProps<
  "grid",
  {
    snapshot: () => Snapshot;
    filesOnScreen: () => { entry: Id; path: string; executions: number }[];
    conversation: Conversation;
    ask: (text: string) => void;
    reportTyping: (length: number) => void;
  }
>)}
  <div class="h-full min-h-0 border-l" data-region="assistant">
    {#if aside}
      {#if asideHandle}{@render aside(asideHandle)}{/if}
    {:else}
    <Assistant
      {conversation}
      {chat}
      thinking={tutorThinking === undefined ? undefined : thinking}
      textSize={textSizes.assistant}
      onAsk={ask}
      oninput={(event: Event) =>
        reportTyping(
          (event.currentTarget as HTMLTextAreaElement | null)?.value.length ??
            0,
        )}
      filesOnScreen={filesOnScreen()}
    />
    {/if}
  </div>
{/snippet}

<div
  class="bg-background h-full min-h-0 w-full {chrome}"
  data-region="shell"
  bind:this={shell}
>
  <GridView
    {snippets}
    orientation={Orientation.HORIZONTAL}
    proportionalLayout={false}
    onReady={({ api }) => onAPI(api)}
  />
</div>

<style>
  /* Lines marked by `AsideHandle.highlight` and the tutor's `show` (`handles.ts`).
     Global because Monaco draws them, not this component. */
  :global(.wsfs-hinted-line) {
    background: color-mix(in oklab, #f59e0b 22%, transparent);
  }
  :global(.wsfs-hinted-gutter) {
    border-left: 3px solid #f59e0b;
    margin-left: 3px;
  }
</style>
