<!--
  @component
  One open file, as a dock panel: text in an editor (with a terminal under a
  `.py`, `.c`, `.cpp` or `.go` file, and what is drawn from it beside a `.md`
  or `.tree.json` file), bytes in a preview, whiteboards, notebooks and the
  rest in their own views, and the files the app acts on as forms.
  Mounted by the dock, which passes `params`; page-only tests (it needs
  monaco).

  The row of controls along its top is `FileToolbar.svelte`. The editor and
  the terminal under it, and the keys that run the file, are
  `terminal.svelte.ts`. What a JSON file's or a drawn file's text needs --
  settling, storing -- is `structured.svelte.ts`. The editors themselves are
  mounted here.
-->
<script lang="ts">
  /**
   * One open file. What it is decides what shows: text goes to the editor,
   * bytes to a preview, and a `.py`, C/C++ or Go source file gets a terminal underneath it.
   *
   * The kind comes from the content the workspace actually holds, not from the
   * name -- the name only decides whether the file is worth running.
   */
  import type { IDockviewPanelProps } from "dockview";

  import { Editor } from "../editors/code";
  import History from "./History.svelte";
  import Preview from "./Preview.svelte";
  import ProblemHeader from "./ProblemHeader.svelte";
  import FileToolbar from "./FileToolbar.svelte";
  import { headerFor } from "./headers";
  import { runnable as isCpp } from "../kernels/cpp";
  import Runner, { type Outcome } from "./Runner.svelte";
  import {
    Orientation,
    SplitView,
    type PanelProps,
  } from "../dockview";
  import type { Workspace } from "../wsfs";
  import type { Maximization } from "./maximized.svelte";
  import type { CppRunner, KernelPool } from "./kernels";
  import type { OpenFile } from "./open-file.svelte";
  import type { RunStart } from "./recording";
  import type { Payload } from "../wsfs/content";
  import type { RunHistory } from "./runs.svelte";
  import { Faces, WIDE_ENOUGH } from "./faces.svelte";
  import { TextSize } from "./textsize.svelte";
  import { onDestroy, onMount, tick, untrack } from "svelte";
  import { dialectOf } from "../json/dialect";
  import { toShown } from "../line-ends";
  import { isCommand } from "../command-key";
  import type { Run as RunCell } from "../editors/notebook/NotebookView.svelte";
  import { documents } from "../documents/registry.svelte";
  import { besideFor, viewFor } from "../documents/views";
  import { atRoot, watchedFiles, type WatchedFiles } from "../editors/settings/watched.svelte";
  import type { Lease } from "./pool";
  import type { Kernel } from "../kernels/python";
  import { settleJson, storeLocalWrites } from "./structured.svelte";
  import { runOnKeys, TerminalSplit } from "./terminal.svelte";
  import type Self from "./FileView.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./FileView.harness.svelte";

  /*
   * EVERY EDITOR BUT THE TEXT EDITOR IS LOADED WHEN A FILE NEEDS IT, not
   * with the page: a board, a notebook, a form and what `views.ts` lists
   * each arrive the first time a file of theirs opens. The
   * module system keeps each once loaded, so a second file is immediate.
   */
  const loadBoard = () => import("../editors/whiteboard/BoardView.svelte").then((m) => m.default);
  const loadNotebook = () => import("../editors/notebook/NotebookView.svelte").then((m) => m.default);
  const loadSettings = () => import("../editors/settings/SettingsView.svelte").then((m) => m.default);

  type Params = {
    /** The file this panel shows, with its room and editor wiring. */
    openFile: OpenFile;
    /** The open workspace. */
    workspace: Workspace;
    /** Open the file at this path, answering whether there is one: for a link in a file's preview. */
    openPath?: (path: string) => boolean;
    /** Where the terminal's Python kernels come from. */
    kernelPool: KernelPool;
    /** What C, C++ and Go files run on; without it they are run as Python. */
    cppRunner?: CppRunner;
    /**
     * How big the text in the open files is -- ONE size for all of them, so
     * that a person who has found a comfortable size and then opens the next
     * file gets that file at the size they set. Its own if the panel was
     * mounted without one.
     */
    textSize?: TextSize;
    /** How much of a file's run history its terminal shows. See `runs.svelte.ts`. */
    runs?: RunHistory;
    /**
     * Whether the documents have been given the whole workspace, and how to
     * ask for that. Absent when this panel was mounted somewhere with nothing
     * to give -- a test, or a host that draws its own chrome -- and then the
     * toolbar simply does not offer it.
     */
    maximization?: Maximization;
    /** Every run, as it ends. */
    onRunEnd: (outcome: Outcome) => void;
    /** Every run as it starts, with the promise it will finish by. */
    onRun?: (runStart: RunStart) => void;
    /**
     * Where the workspace's watched files stand, which decides whether a file
     * at its root opens as a form. The workspace's own, fetched once and then
     * told by its stream, when not given.
     */
    watchedFiles?: WatchedFiles;
  };

  let { params, api }: IDockviewPanelProps<Params> = $props();

  /**
   * A WHITEBOARD IS DECIDED BY NAME, unlike everything else here: a new board
   * is an empty file, and an empty file's content says nothing. Read once --
   * a board renamed away from `.board` keeps its whiteboard until reopened,
   * rather than turning into an empty text editor under somebody's drawing.
   *
   * A board is otherwise a text file like any other: JSON records in the
   * file's own room, drawn by tldraw (`lib/editors/whiteboard/text-records.ts`). It
   * is opened, shared, stored and restored the way text is, and its text can
   * be shown beside it and edited there.
   */
  const opensIn = untrack(() => viewFor(params.openFile.path));
  const board = opensIn?.name === "board";
  let boardTextShown = $state(false);

  /**
   * A NOTEBOOK, likewise decided by name: its cells, edited where they
   * stand, are a view of the file's JSON text (`lib/editors/notebook/model.ts`),
   * which can be shown beside them.
   */
  const notebook = opensIn?.name === "notebook";
  /*
   * A DECK, a BEAT, a CIRCUIT, a MOLECULE, likewise by name: each a format's
   * own editor over the file's JSON text (`lib/json/document.ts`), with the
   * text beside it -- `opensIn.editor`, from the table in `lib/documents/views.ts`.
   */
  /**
   * A FILE THE APP ACTS ON, as a form (`lib/editors/settings`): a file at the
   * workspace's root that the workspace's watched list names with a schema.
   * NOT BY NAME ALONE -- a `settings.json` in a student's own work is just
   * text -- so a file at the root waits for that list, fetched once per
   * workspace, before it is drawn as anything. Not read once, as the name
   * is: the list arrives after the panel is up.
   */
  const watchList = $derived(
    opensIn === undefined && atRoot(params.openFile.path)
      ? (params.watchedFiles ?? watchedFiles(params.workspace))
      : undefined,
  );
  const settings = $derived(watchList?.formAt(params.openFile.path));
  /** A file at the root, while the list that says what it is is on its way. */
  const isDeciding = $derived(watchList?.pending ?? false);
  /**
   * Its tab says what its people call it ("Activity settings"), not its bare
   * name. A watched file can't be renamed, so nothing names the tab again.
   * No dock in a test, which mounts the panel on its own.
   */
  const title = $derived(settings?.title);
  $effect(() => {
    const currentTitle = title;
    if (currentTitle) untrack(() => api?.setTitle(currentTitle));
  });

  /** Files drawn by an editor of their own, whose text is shown only when asked. */
  const visual = $derived(opensIn !== undefined || settings !== undefined);

  /**
   * ONE KERNEL FOR THE NOTEBOOK, held while it is open: cells share what
   * they define, as in Jupyter. The pool never hands a kernel out twice, so
   * this one is the notebook's alone until the panel closes.
   */
  let kernel: Promise<Lease<Kernel>> | undefined;
  /**
   * Its name in the file: each run is marked with it, so outputs another
   * session's kernel made -- whose definitions this kernel does not have --
   * can be said as such. A new one each time the panel opens, as the
   * kernel is.
   */
  const kernelName = crypto.randomUUID().slice(0, 8);
  const runCell: RunCell = async (code, output) => {
    kernel ??= params.kernelPool.acquire();
    const job = (await kernel).value.run({ code, on: { output: (one) => output(one as never) } });
    await job.result;
    return { ok: true };
  };
  onDestroy(() => void kernel?.then((lease) => lease.release()));

  let binary = $state<Extract<Payload, { kind: "binary" }>>();

  /**
   * Whether this panel is still on screen.
   *
   * A read is a round trip and a panel can be closed during one -- a tab
   * shutting, a workspace being put away, a test ending. The read then fails
   * against a workspace nobody is holding any more, and answering it would
   * be answering to nothing.
   */
  let isOnScreen = true;
  onDestroy(() => (isOnScreen = false));

  const read = () => {
    params.workspace
      .read(params.openFile.path)
      .then((content) => {
        if (!isOnScreen || !content) return;
        if (content.kind === "text") params.openFile.share(content.text);
        else binary = content;
      })
      /**
       * Caught, because an uncaught one is a console error that says nothing
       * anybody can act on. Nothing is lost by failing here: content is
       * re-fetchable, the panel goes on showing what it has, and the view
       * says "Opening ..." for as long as it has nothing at all.
       */
      .catch(() => undefined);
  };

  /**
   * A file that was text can stop being text.
   *
   * It used to say "shared text can't become binary" here and stop watching,
   * which is the assumption a two-browser test disproved: somebody with the
   * file closed -- another client, a script, a kernel writing an image where
   * a `.py` used to be -- can write bytes over it, and the write lands. The
   * room finds out and records it as `replacement`; this is what turns that into
   * something the person looking at the editor can see.
   */
  $effect(() => {
    const { openFile, workspace } = params;
    const { id } = openFile;
    return workspace.watch((changes) => {
      const mine = changes.filter(({ entry }) => entry === id);
      if (mine.length === 0) return;
      /**
       * STILL OPENING: anything that happens to it is a reason to try again.
       * A file opened the moment it appears in the tree -- an upload still
       * on its way -- is not in the workspace's index yet, so the first read
       * fails; the change that puts it there is the moment it can succeed.
       */
      if (binary === undefined && !openFile.sharedText?.room) return read();
      if (!mine.some(({ kind }) => kind === "write")) return;
      // A shared file only re-reads once its room says it is no longer text.
      // Otherwise every keystroke anybody stores would pull the whole file
      // back over the document that already has it.
      if (openFile.sharedText && openFile.sharedText.room?.replacement === undefined)
        return;
      read();
    });
  });

  onMount(() => {
    read();
  });

  let runnable = $derived(
    params.openFile.path.endsWith(".py") ||
    (params.cppRunner !== undefined && isCpp(params.openFile.path)),
  );

  /**
   * The size everything in this panel is drawn at.
   *
   * The editor is TOLD its size rather than styled into it: monaco measures
   * its own lines to place the cursor, so a font size it did not agree to is
   * a caret that lands between characters. `size` is the option it agrees to,
   * and 14 is the size it is drawn at ordinarily.
   */
  const EDITOR = 14;

  /**
   * WHAT IS DRAWN FROM THE TEXT, beside it: a Markdown file's preview, a
   * `.tree.json` file's structure (`BESIDE` in `lib/documents/views.ts`).
   * Both are views of the one shared document, and `faces` is which of the
   * two is looked at. Decided by the name, like a board.
   */
  const beside = $derived(besideFor(params.openFile.path));
  const faces = $derived(beside && new Faces(beside.name));
  /** The text alone until its room is open: before that there is no shared text for anything to be drawn from. */
  const shown = $derived(faces && params.openFile.sharedText?.room?.ready ? faces.shown : "text");
  /** Made the first time it is looked at, and then only put out of sight: coming back to it is coming back to a place. */
  let isDrawn = $state(false);
  let panelElement = $state<HTMLElement>();
  let drawnPane = $state<HTMLElement>();
  let panelWidth = $state(0);
  /** Behind another tab of the dock nothing is drawn again until it is looked at. A test page has no dock. */
  let isInFront = $state(true);
  $effect(() => {
    if (!api) return;
    isInFront = api.isVisible;
    const heard = api.onDidVisibilityChange(({ isVisible }) => (isInFront = isVisible));
    return () => heard.dispose();
  });
  $effect.pre(() => {
    if (shown !== "text") isDrawn = true;
  });

  const focusOnShown = () => {
    if (shown === "drawn") (drawnPane?.querySelector<HTMLElement>("[tabindex='0']") ?? drawnPane)?.focus({ preventScroll: true });
    else params.openFile.sharedText?.editor?.focus();
  };

  /**
   * Ctrl/Cmd+Shift+V turns from the text to what stands for it, and back,
   * with the keyboard going along. From those two only: in a field (the
   * search in the text, say) it pastes without its look, as everywhere.
   */
  const flipOnKeys = async (event: KeyboardEvent) => {
    if (!faces || !beside?.standsForText || event.key.toLowerCase() !== "v" || !event.shiftKey || !isCommand(event)) return;
    if (!params.openFile.sharedText?.editor?.hasTextFocus() && !drawnPane?.contains(document.activeElement)) return;
    event.preventDefault();
    event.stopPropagation();
    faces.flip();
    await tick();
    focusOnShown();
  };

  /** When the side the keyboard is in goes out of sight, or the button it is on goes away, it goes to what is shown. */
  $effect.pre(() => {
    void [shown, faces?.isNarrow];
    const from = document.activeElement;
    if (!from || !untrack(() => panelElement)?.contains(from)) return;
    void tick().then(() => {
      if (!from.isConnected || from.closest("[inert]")) focusOnShown();
    });
  });

  /** What the text editor knows of how such a file is written. */
  $effect(() => {
    const [editor, load] = [params.openFile.sharedText?.editor, beside?.helpWriting];
    if (!editor || !load) return;
    let isOver = false;
    let help: { dispose(): void } | undefined;
    void load().then((helpWriting) => {
      if (!isOver) help = helpWriting(editor);
    });
    return () => {
      isOver = true;
      help?.dispose();
    };
  });

  /** A JSON file settles its conflicts, and the tutor can read and edit it. See `structured.svelte.ts`. */
  settleJson({
    openFile: () => params.openFile,
    dialect: () => (beside?.name === "json" ? dialectOf(params.openFile.path) : undefined),
    panel: () => panelElement,
  });

  /** The tutor finds an open document by its path, which a rename changes. */
  $effect(() => documents.rename(params.openFile.id, params.openFile.path));

  /** Every write this tab makes into a drawn file's text is stored. See `structured.svelte.ts`. */
  storeLocalWrites({ openFile: () => params.openFile, visual: () => visual });

  /** Put the text editor's cursor at `offset` in the file's text and show it -- where the tree says to look. */
  const revealInText = async (offset: number) => {
    if (faces?.shown === "drawn") faces.choose(faces.isNarrow ? "text" : "both");
    await tick();
    const editor = params.openFile.sharedText?.editor;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const position = model.getPositionAt(toShown(params.openFile.sharedText?.room?.text.toString() ?? "", offset));
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
  };
  /** Its own, for a panel mounted by something that keeps no sizes -- a test,
   *  or any other host of this component. */
  const alone = new TextSize("documents");
  let textSize = $derived(params.textSize ?? alone);

  /** Room for the text and what is drawn from it side by side, at the size they are read at. */
  $effect.pre(() => {
    if (faces && panelWidth > 0) faces.isNarrow = beside?.standsForText === true && panelWidth < WIDE_ENOUGH * textSize.scale;
  });

  /**
   * What the activity's settings show above this file, when it is a starter
   * file that has some (`headers.ts`): the problem it is an answer to, say.
   * Derived from the path rather than read once, so a file that moves stops
   * -- or starts -- carrying a header along with the path.
   */
  let problem = $derived(headerFor(params.openFile.path));

  /**
   * Offered on every open file, not only when something looks wrong.
   *
   * The moment a person needs this is the moment they believe work has gone,
   * and that is the worst moment to go looking for where it lives. A line
   * that is always there costs one row and is already known when it matters.
   */
  let historyShown = $state(false);

  /**
   * The terminal underneath, while there is one.
   *
   * Bound rather than reached for, because whether this file can be run is
   * the whole condition on the shortcut below: a `.py` file has a runner and
   * this holds it; anything else has none and this stays undefined.
   */
  let runner = $state<Runner>();

  /**
   * The editor above and the terminal under it, with a handle between them:
   * the terminal comes and goes with the file's name, and shuts down to its
   * header. See `terminal.svelte.ts`.
   */
  const panes = { document: documentPane, terminal: terminalPane };
  const split = new TerminalSplit(() => runnable, () => textSize);

  /** Ctrl/Cmd+S and Shift+Enter in the editor run the file. See `runOnKeys`. */
  runOnKeys(() => params.openFile.sharedText?.editor, () => runner);
</script>

<!--
  ONE PANEL, WHICHEVER WAY THE FILE TURNS OUT.

  The toolbar is drawn before anything knows what the file holds, so nothing
  moves underneath the pointer when the content arrives -- and so the slider
  is in the same place on a picture as it is on a program.
-->
<div
  bind:this={panelElement}
  bind:clientWidth={panelWidth}
  class="panel"
  data-region="file"
  data-text-scale
  style:--wsfs-text-scale={textSize.scale}
>
    <!-- The row about the file, rather than part of it. -->
    <FileToolbar
      openFile={params.openFile}
      {visual}
      {opensIn}
      form={settings !== undefined}
      {board}
      {beside}
      {faces}
      {textSize}
      maximization={params.maximization}
      bind:historyShown
      bind:textShown={boardTextShown}
    />

    {#if params.openFile.sharedText}
      <History
        workspace={params.workspace}
        entry={params.openFile.id}
        path={params.openFile.path}
        text={params.openFile.sharedText.room?.ready ? params.openFile.sharedText.room.text : undefined}
        bind:open={historyShown}
      />
    {/if}

    {#if board}
      {@const room = params.openFile.sharedText?.room}
      <div class="body">
        <!--
          Only once the room is open: the board reads and writes the room's
          text, and before that there is no shared text for it to be a view of
          -- drawing on an unsynchronized document would write a new, empty
          board over the real one.
        -->
        {#if room?.ready && params.openFile.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                {#await loadBoard() then BoardView}
                <BoardView
                  entry={params.openFile.id}
                  path={params.openFile.path}
                  text={room.text}
                  awareness={room.awareness as never}
                  onWrite={() => params.openFile.sharedText?.reportWrite()}
                  readonly={params.openFile.readonly}
                  assets={params.workspace.assets}
                  reveal={(offset) => {
                    boardTextShown = true;
                    // Once the editor is mounted beside it.
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
                {:catch}
                  <p class="text-destructive p-4 text-sm" data-region="editor-unloaded">This editor could not be loaded. Reload the page to try again; the file is safe.</p>
                {/await}
              {/key}
            </div>
            {#if boardTextShown}
              <div class="board-text" data-region="board-text">
                <Editor.Component
                  {...params.openFile.sharedText.props}
                  file={params.openFile.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else if params.openFile.sharedText?.room?.replacement}
          <p class="text-destructive p-4 text-sm" data-region="replaced">
            Somebody wrote {params.openFile.sharedText.room.replacement.mime} over this board.
          </p>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening the board…</p>
        {/if}
      </div>
    {:else if notebook}
      {@const room = params.openFile.sharedText?.room}
      <div class="body">
        {#if room?.ready && params.openFile.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                {#await loadNotebook() then NotebookView}
                <NotebookView
                  text={room.text}
                  readonly={params.openFile.readonly}
                  onWrite={() => params.openFile.sharedText?.reportWrite()}
                  run={runCell}
                  kernel={kernelName}
                  entry={params.openFile.id}
                  path={params.openFile.path}
                  assets={params.workspace.assets}
                  reveal={(offset) => {
                    boardTextShown = true;
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
                {:catch}
                  <p class="text-destructive p-4 text-sm" data-region="editor-unloaded">This editor could not be loaded. Reload the page to try again; the file is safe.</p>
                {/await}
              {/key}
            </div>
            {#if boardTextShown}
              <div class="board-text" data-region="notebook-text">
                <Editor.Component
                  {...params.openFile.sharedText.props}
                  file={params.openFile.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening the notebook…</p>
        {/if}
      </div>
    {:else if opensIn?.editor}
      {@const room = params.openFile.sharedText?.room}
      <div class="body">
        {#if room?.ready && params.openFile.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                {#await opensIn.editor() then DocumentEditor}
                <DocumentEditor
                  entry={params.openFile.id}
                  path={params.openFile.path}
                  text={room.text}
                  readonly={params.openFile.readonly}
                  onWrite={() => params.openFile.sharedText?.reportWrite()}
                  reveal={(offset: number) => {
                    boardTextShown = true;
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
                {:catch}
                  <p class="text-destructive p-4 text-sm" data-region="editor-unloaded">This editor could not be loaded. Reload the page to try again; the file is safe.</p>
                {/await}
              {/key}
            </div>
            {#if boardTextShown}
              <div class="board-text" data-region="document-text">
                <Editor.Component
                  {...params.openFile.sharedText.props}
                  file={params.openFile.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening…</p>
        {/if}
      </div>
    {:else if settings && watchList}
      {@const room = params.openFile.sharedText?.room}
      <div class="body">
        {#if room?.ready && params.openFile.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                {#await loadSettings() then SettingsView}
                <SettingsView
                  entry={params.openFile.id}
                  path={params.openFile.path}
                  text={room.text}
                  readonly={params.openFile.readonly}
                  onWrite={() => params.openFile.sharedText?.reportWrite()}
                  reveal={(offset: number) => {
                    boardTextShown = true;
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                  watchedFiles={watchList}
                />
                {:catch}
                  <p class="text-destructive p-4 text-sm" data-region="editor-unloaded">This editor could not be loaded. Reload the page to try again; the file is safe.</p>
                {/await}
              {/key}
            </div>
            {#if boardTextShown}
              <div class="board-text" data-region="settings-text">
                <Editor.Component
                  {...params.openFile.sharedText.props}
                  file={params.openFile.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening…</p>
        {/if}
      </div>
    {:else if isDeciding}
      <p class="text-muted-foreground p-4 text-sm">
        Opening {params.openFile.path}…
      </p>
    {:else if binary}
      <div class="body">
        {#if params.openFile.sharedText?.room?.replacement}
          <p
            class="bg-destructive/10 text-destructive border-destructive/30 shrink-0 border-b px-3 py-2 text-sm"
            data-region="replaced"
          >
            Somebody wrote {params.openFile.sharedText.room.replacement.mime} over this
            file. What you were editing is no longer what it holds.
          </p>
        {/if}
        <!-- The preview fills what the notice above it left, rather than the
           whole panel: `h-full` under a row that is also in the panel is a
           panel and a bit, and the bottom of the picture goes off the end. -->
        <div class="min-h-0 flex-1">
          <Preview path={params.openFile.path} payload={binary} />
        </div>
      </div>
    {:else if params.openFile.sharedText}
      <div class="text">
        {#if problem !== undefined}
          <ProblemHeader content={problem} />
        {/if}
        <div class="split">
          <!--
          OVER the editor rather than above it.
          A notice that takes a row pushes every line of code down the moment it
          appears and pulls them back up when it goes -- and these come and go on
          their own schedule, not the reader's. Floating it means the thing being
          read never moves, which is the only way a transient notice is bearable.
        -->
          {#if params.openFile.sharedText.room?.trouble}
            {@const trouble = params.openFile.sharedText.room.trouble}
            <p
              class="pointer-events-none absolute top-2 right-2 z-[100] rounded-md border px-2 py-1 text-xs shadow-sm {trouble.passing
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                : 'bg-destructive/10 text-destructive border-destructive/30'}"
              data-region="trouble"
            >
              {trouble.message} — what you type is kept, and goes when it can.
            </p>
          {/if}
          <SplitView
            orientation={Orientation.VERTICAL}
            proportionalLayout={false}
            snippets={panes}
            onReady={({ api }) => void split.ready(api)}
          />
        </div>
      </div>
    {:else}
      <p class="text-muted-foreground p-4 text-sm">
        Opening {params.openFile.path}…
      </p>
    {/if}
</div>

<!--
  Both notices are SAID rather than hidden. Typing into a document that is
  reaching nobody is safe -- it is kept, and it goes when the room comes back
  -- but a person who is not told assumes their work is where everybody
  else's is. Amber for that, and destructive for a file that stopped being
  the text on screen, because only one of the two has already cost something.
-->

<!--
  The two halves of the splitter, as snippets rather than components.

  A snippet is compiled here and mounted there, so both still read the panel's
  `params` and this component's state directly -- the editor's size follows the
  slider in the toolbar above it, and the terminal's collapse button reaches
  the panel handle held up in the script. Nothing is threaded through
  `addSnippetPanel`, which is why neither takes any parameters.
-->
{#snippet documentPane(_pane: PanelProps<"split", {}>)}
  {#if params.openFile.sharedText}
    <!-- `props` is everything the editor was configured with and the file is
         the one thing that differs per panel. Spreading is what makes
         `onEditor` reach anybody -- it was being carried this far and dropped.
         `size` comes after it because the panel's slider outranks whatever
         the workspace configured every editor with. -->
    {@const room = params.openFile.sharedText.room}
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="document" data-face={shown} onkeydowncapture={flipOnKeys}>
      <!-- Put out of sight rather than taken away: the caret, the place, what
           Ctrl+Z takes back and what is still to be sent are all the editor's. -->
      <div class="text-editor" inert={shown === "drawn"}>
        <Editor.Component
          {...params.openFile.sharedText.props}
          file={params.openFile.sharedText.file}
          size={textSize.px(EDITOR)}
        />
      </div>
      {#if beside && isDrawn && room?.ready}
        <div class="drawn" class:is-tree={!beside.standsForText} bind:this={drawnPane} inert={shown === "text"} tabindex="-1" data-region="beside">
          {#key room}
            {#await beside.view() then BesideText}
              <BesideText
                path={params.openFile.path}
                text={room.text}
                readonly={params.openFile.readonly}
                onWrite={() => params.openFile.sharedText?.reportWrite()}
                reveal={revealInText}
                workspace={params.workspace}
                open={params.openPath}
                editor={params.openFile.sharedText.editor}
                shown={shown !== "text" && isInFront}
              />
            {:catch}
              <p class="text-destructive p-4 text-sm" data-region="editor-unloaded">The {beside.noun} could not be loaded. Reload the page to try again; the file is safe.</p>
            {/await}
          {/key}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet terminalPane(_pane: PanelProps<"split", {}>)}
  {#if params.openFile.sharedText}
    <Runner
      bind:this={runner}
      kernelPool={params.kernelPool}
      cppRunner={params.cppRunner}
      sharedText={params.openFile.sharedText}
      runs={params.runs}
      collapsed={split.collapsed}
      onCollapse={split.collapse}
      onRunEnd={params.onRunEnd}
      onRun={params.onRun}
    />
  {/if}
{/snippet}

<style>
  /*
   * The text and what is drawn from it: half each, or for a tree, which is
   * narrow, two fifths up to a width; or one of them on top of the other. The
   * one out of sight keeps a size, the panel's, so that it is laid out,
   * scrolled and ready when it is turned to; at no size at all, the editor
   * would lose its place. The two are shares rather than a second resizable
   * pane, so that opening such a file does not move the splitter people
   * already set between the editor and the terminal.
   */
  .document {
    position: relative;
    display: flex;
    height: 100%;
    min-height: 0;
  }
  .text-editor,
  .drawn {
    flex: 1 1 50%;
    min-width: 0;
    height: 100%;
  }
  .drawn {
    overflow: hidden;
    border-left: 1px solid var(--border);
    outline: none;
  }
  .drawn.is-tree {
    flex: 0 0 clamp(16rem, 40%, 32rem);
  }
  .document[data-face="drawn"] .drawn {
    flex: 1 1 100%;
  }
  .document[data-face="drawn"] .text-editor,
  .document[data-face="text"] .drawn {
    position: absolute;
    inset: 0;
    visibility: hidden;
  }
  .document[data-face="drawn"] .drawn {
    border-left: none;
  }
  /*
   * A board and, when asked for, its text: the drawing takes what the text
   * leaves.
   */
  .board-document {
    display: flex;
    flex: 1 1 auto;
    min-height: 0;
  }
  .board-pane {
    display: flex;
    flex: 1;
    min-width: 0;
  }
  .board-text {
    width: clamp(18rem, 40%, 36rem);
    flex-shrink: 0;
    border-left: 1px solid var(--border);
  }

  /*
   * The toolbar takes its row and whatever the file turned out to be takes
   * the rest. `flex` rather than the `height: 100%` this used to carry: a
   * hundred percent of the panel, underneath a row that is also in it, is a
   * panel and a bit -- so the terminal went off the bottom by exactly the
   * height of the strip above it.
   */
  .panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
  }
  .body {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-height: 0;
  }
  /*
   * The problem statement takes what it needs -- itself capped -- and the
   * splitter takes the rest.
   *
   * A COLUMN THAT MAY BE NARROWER THAN WHAT IS IN IT is what `min-width: 0`
   * is for here: a flex item will not go below the widest thing inside it, so
   * one long line of code in the problem statement set the width of this whole
   * panel, and dragging the dock's splitter left could not take it back. The
   * panel got smaller; the row did not, and the code block's buttons went out
   * past the edge with it. Zero is that item with permission to shrink, which
   * hands the overflow back to the things built to scroll it.
   */
  /* Positioned: an expanded problem statement lays itself over the whole of
     it -- see ProblemHeader. */
  .text {
    position: relative;
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
  }
  /* Positioned, because the trouble notice inside it floats over the editor
     rather than taking a row of its own -- see the markup. */
  .split {
    position: relative;
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    /*
     * A HANDLE THAT CAN BE FOUND.
     *
     * The dock's own splitters need no highlight because the panels either
     * side of them draw borders; this one sits between an editor and a
     * terminal that already has a top border, so with the theme's transparent
     * sash there is nothing to say the boundary can be dragged at all. The
     * variable is dockview's own, set here so only this splitter takes it.
     */
    --dv-active-sash-color: var(--ring);
  }
</style>

<!--
  TESTS, on a page only: this panel mounts a monaco editor, which cannot be
  loaded under jsdom, so Vitest leaves this component out (`vite.config.ts`)
  and `npm run report` runs these in Chromium. One at a time either way --
  two monaco editors starting at once race the one-at-a-time guard the editor
  puts around bringing the workspace's services up, which is a failure that
  belongs to the harness rather than to anything under test.
-->

<!--
  The editor and the terminal are two panels with a handle between them. The
  handle is the whole point of the change: the two used to be rows of a grid,
  and a grid row is not draggable.
-->
{#snippet editorAndTerminalSplit(
  FileView: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.panel("exercise.py")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...fixture.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.waitForLayout();
    const sashes = h.sashesIn(pocket.panel);
    note(`runner ${h.heightOf(pocket.panel, "runner")}px, ${sashes.length} handle(s)`);
    await capture(pocket.panel);

    expect(h.regionIn(pocket.panel, "runner")).not.toBe(null);
    expect(sashes.length).toBe(1);
    expect(getComputedStyle(sashes[0]!).cursor).toBe("ns-resize");
  })}
{/snippet}

<!--
  Minimizing the terminal gives its height to the editor, and back -- down to
  its own header and no further: the controls have to stay reachable or there
  is no way back.
-->
{#snippet minimizingGivesTheEditorTheHeight(
  FileView: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.panel("exercise.py")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...fixture.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.waitForLayout();
    const openHeight = h.heightOf(pocket.panel, "runner");
    await capture(pocket.panel, "open");

    await user.click(h.mustFind(pocket.panel, "run-collapse"));
    await h.sleep(300);

    const shutHeight = h.heightOf(pocket.panel, "runner");
    note(`${openHeight}px open, ${shutHeight}px shut`);
    await capture(pocket.panel, "shut");

    expect(shutHeight).toBeLessThan(openHeight);
    expect(shutHeight).toBeGreaterThan(0);
    expect(h.mustFind(pocket.panel, "outputs").hidden).toBe(true);

    await user.click(h.mustFind(pocket.panel, "run-collapse"));
    await h.sleep(300);

    const reopenedHeight = h.heightOf(pocket.panel, "runner");
    note(`${reopenedHeight}px reopened`);
    await capture(pocket.panel, "reopened");

    expect(reopenedHeight).toBeGreaterThan(shutHeight);
    expect(h.mustFind(pocket.panel, "outputs").hidden).toBe(false);
  })}
{/snippet}

<!--
  The toolbar's maximize asks the workspace to stand aside. The button turns
  round, which is the way back for somebody who got here by double-clicking a
  tab and does not know they did.
-->
{#snippet maximizeAsksTheWorkspace(
  FileView: typeof Self,
  pocket: { panel: HTMLElement; hidden: boolean },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.panel("exercise.py", (to) => (pocket.hidden = to))}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...fixture.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.waitForLayout();
    const button = h.mustFind(pocket.panel, "maximize");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    await user.click(button);
    await h.frames(2);

    note(`asked to hide the neighbors: ${pocket.hidden}`);
    await capture(pocket.panel);

    expect(fixture.maximization.on).toBe(true);
    expect(pocket.hidden).toBe(true);
    expect(h.mustFind(pocket.panel, "maximize").getAttribute("aria-pressed")).toBe(
      "true",
    );

    await user.click(h.mustFind(pocket.panel, "maximize"));
    await h.frames(2);

    expect(fixture.maximization.on).toBe(false);
    expect(pocket.hidden).toBe(false);
  })}
{/snippet}

<!--
  A file the app acts on opens as a form: at the workspace's root, named by
  the workspace's watched list with a schema. Its text is offered beside it.
-->
{#snippet aWatchedFileOpensAsAForm(
  FileView: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.panel("settings.json", undefined, {
    path: "settings.json",
    source: h.SETTINGS_TEXT,
    room: true,
    watchedStates: h.WATCHED_STATES,
  })}
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...fixture.props} />
  </div>
  {test(async ({ expect, capture, user }) => {
    await h.waitForLayout();
    expect(h.regionIn(pocket.panel, "settings-form")).not.toBe(null);
    expect(h.regionIn(pocket.panel, "settings-text")).toBe(null);
    await capture(pocket.panel, "form");

    await user.click(h.mustFind(pocket.panel, "board-text-toggle"));
    await h.sleep(500);
    expect(h.regionIn(pocket.panel, "settings-text")).not.toBe(null);
    await capture(pocket.panel, "with its text");
  })}
{/snippet}

<!--
  NOT BY NAME: the same name deeper in the workspace is text, and so is one
  at the root that the watched list doesn't name.
-->
{#snippet theNameAloneIsText(
  FileView: typeof Self,
  pocket: { deeper: HTMLElement; unnamed: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const deeper = h.panel("settings.json", undefined, {
    path: "week-1/settings.json",
    source: h.SETTINGS_TEXT,
    room: true,
    watchedStates: h.WATCHED_STATES,
  })}
  {@const unnamed = h.panel("settings.json", undefined, {
    path: "settings.json",
    source: h.SETTINGS_TEXT,
    room: true,
    watchedStates: [],
  })}
  <div bind:this={pocket.deeper} style="height: 240px; width: 100%">
    <FileView {...deeper.props} />
  </div>
  <div bind:this={pocket.unnamed} style="height: 240px; width: 100%">
    <FileView {...unnamed.props} />
  </div>
  {test(async ({ expect }) => {
    await h.waitForLayout();
    for (const panel of [pocket.deeper, pocket.unnamed]) {
      expect(h.regionIn(panel, "settings")).toBe(null);
      expect(panel.querySelector(".monaco-editor")).not.toBe(null);
    }
  })}
{/snippet}

<!--
  A file with nothing to run gets the whole panel: one panel, so no boundary
  and nothing to drag.
-->
{#snippet nothingToRunGetsThePanel(
  FileView: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fixture = h.panel("notes.txt")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...fixture.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.waitForLayout();
    note(`${h.sashesIn(pocket.panel).length} handle(s)`);
    await capture(pocket.panel);

    expect(h.regionIn(pocket.panel, "runner")).toBe(null);
    expect(h.sashesIn(pocket.panel).length).toBe(0);
  })}
{/snippet}
