<!--
  @component
  One open file, as a dock panel: text in an editor (with a terminal under a
  `.py`, `.c` or `.cpp` file), bytes in a preview, and whiteboards, notebooks
  and JSON in their own views. Mounted by the dock, which passes `params`;
  page-only tests (it needs monaco).
-->
<script lang="ts">
  /**
   * One open file. What it is decides what shows: text goes to the editor,
   * bytes to a preview, and a `.py` or C/C++ source file gets a terminal underneath it.
   *
   * The kind comes from the content the workspace actually holds, not from the
   * name -- the name only decides whether the file is worth running.
   */
  import type { IDockviewPanelProps, ISplitviewPanel } from "dockview";
  import { LayoutPriority } from "dockview";

  import { Editor } from "../editor";
  import History from "./History.svelte";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import Maximize from "@lucide/svelte/icons/maximize-2";
  import Minimize from "@lucide/svelte/icons/minimize-2";
  import Preview from "./Preview.svelte";
  import SyncState from "./SyncState.svelte";
  import ProblemHeader from "./ProblemHeader.svelte";
  import { headerFor } from "./headers";
  import { runnable as isCpp } from "../kernels/cpp";
  import Runner, { type Outcome } from "./Runner.svelte";
  import TextSizeSlider from "./shell/TextSizeSlider.svelte";
  import { Button } from "../components/ui/button";
  import {
    Orientation,
    SplitView,
    type PanelProps,
    type ViewAPI,
  } from "../dockview";
  import type { Workspace } from "../wsfs";
  import type { CppRunner, KernelPool, Maximized, OpenFile } from "./Workspace.svelte";
  import type { Payload } from "../wsfs/content";
  import type { RunHistory } from "./runs.svelte";
  import { TextSize } from "./textsize.svelte";
  import { onDestroy, onMount, untrack } from "svelte";
  import { BoardView } from "../whiteboard";
  import Braces from "@lucide/svelte/icons/braces";
  import { JsonTree, dialectOf, settlerFor } from "../json";
  import { JsonDocument, PLAIN_FORMAT, describeJson } from "../json/document";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../documents/registry.svelte";
  import { NotebookView, type Run as RunCell } from "../notebook";
  import { viewFor } from "../documents/views";
  import type { Lease } from "./pool";
  import type { Kernel } from "../kernels/python";
  import ListTree from "@lucide/svelte/icons/list-tree";
  import type Self from "./FileView.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./FileView.harness.svelte";

  type Params = {
    /** The file this panel shows, with its room and editor wiring. */
    opened: OpenFile;
    /** The open workspace. */
    workspace: Workspace;
    /** Where the terminal's Python kernels come from. */
    kernelPool: KernelPool;
    /** What C and C++ files run on; without it they are run as Python. */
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
    maximized?: Maximized;
    /** Every run, as it ends. */
    onFinished: (outcome: Outcome) => void;
    /** Every run as it starts, with the promise it will finish by. */
    onRun?: (started: {
      entry: string | undefined;
      at: string;
      result: Promise<Outcome>;
    }) => void;
  };

  let { params }: IDockviewPanelProps<Params> = $props();

  /**
   * A WHITEBOARD IS DECIDED BY NAME, unlike everything else here: a new board
   * is an empty file, and an empty file's content says nothing. Read once --
   * a board renamed away from `.board` keeps its whiteboard until reopened,
   * rather than turning into an empty text editor under somebody's drawing.
   *
   * A board is otherwise a text file like any other: JSON records in the
   * file's own room, drawn by tldraw (`lib/whiteboard/text-records.ts`). It
   * is opened, shared, stored and restored the way text is, and its text can
   * be shown beside it and edited there.
   */
  const opensIn = untrack(() => viewFor(params.opened.path));
  const board = opensIn?.name === "board";
  let showingBoardText = $state(false);

  /**
   * A NOTEBOOK, likewise decided by name: its cells, edited where they
   * stand, are a view of the file's JSON text (`lib/notebook/model.ts`),
   * which can be shown beside them.
   */
  const notebook = opensIn?.name === "notebook";
  /*
   * A DECK, a BEAT, a CIRCUIT, a MOLECULE, likewise by name: each a format's
   * own editor over the file's JSON text (`lib/json/document.ts`), with the
   * text beside it -- `opensIn.editor`, from the table in `lib/documents/views.ts`.
   */
  /** Files drawn by an editor of their own, whose text is shown only when asked. */
  const visual = opensIn !== undefined;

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
  let showing = true;
  onDestroy(() => (showing = false));

  const read = () => {
    params.workspace
      .read(params.opened.path)
      .then((content) => {
        if (!showing || !content) return;
        if (content.kind === "text") params.opened.share(content.text);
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
   * room finds out and records it as `replaced`; this is what turns that into
   * something the person looking at the editor can see.
   */
  $effect(() => {
    const { opened, workspace } = params;
    const { id } = opened;
    return workspace.watch((changes) => {
      if (
        !changes.some(({ kind, entry }) => entry === id && kind === "written")
      )
        return;
      // A shared file only re-reads once its room says it is no longer text.
      // Otherwise every keystroke anybody stores would pull the whole file
      // back over the document that already has it.
      if (opened.sharedText && opened.sharedText.shared?.replaced === undefined)
        return;
      read();
    });
  });

  onMount(() => {
    read();
  });

  let runnable = $derived(
    params.opened.path.endsWith(".py") ||
    (params.cppRunner !== undefined && isCpp(params.opened.path)),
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
   * A `.tree.json` or `.tree.jsonc` file also gets its structure, beside the text --
   * both views of the one shared document (`lib/json`). Shown by default;
   * the toolbar hides it. Decided by the name, like a board, since that is
   * what says the text is meant to be JSON.
   */
  const dialect = $derived(dialectOf(params.opened.path));
  let showingStructure = $state(true);

  /**
   * Conflicts in a JSON file settle themselves on every client that may
   * write it, tree or no tree (`lib/json/settle.ts`).
   */
  $effect(() => {
    const room = params.opened.sharedText?.shared;
    const now = dialect;
    if (now === undefined || !room?.ready || params.opened.readonly) return;
    const settler = settlerFor(room.text, now, () => params.opened.sharedText?.wrote());
    /**
     * And the tutor may read and edit it, by path, as it can a deck or a
     * notebook (`lib/documents`). Its own document, which does not settle:
     * the settler above does.
     */
    const asText = now === "json" ? new JsonDocument(room.text, PLAIN_FORMAT, { settle: false, wrote: () => params.opened.sharedText?.wrote() }) : undefined;
    const handle: DocumentHandle | undefined = asText && readThenEdit({
      entry: params.opened.id,
      path: params.opened.path,
      format: "json",
      text: () => room.text.toString(),
      describe: () => describeJson(asText),
      picture: () => pictureOf(panelElement),
      edit: (edits, seen) => asText.edit(edits, "tutor", seen),
    });
    if (handle) documents.opened(handle);
    const touched = () => handle && documents.touched(handle.entry);
    panelElement?.addEventListener("pointerdown", touched, true);
    panelElement?.addEventListener("focusin", touched, true);
    return () => {
      settler.destroy();
      panelElement?.removeEventListener("pointerdown", touched, true);
      panelElement?.removeEventListener("focusin", touched, true);
      if (handle) documents.closed(handle.entry, handle);
      asText?.destroy();
    };
  });
  let panelElement = $state<HTMLElement>();

  /**
   * A FILE DRAWN BY AN EDITOR OF ITS OWN is written from two places at once
   * -- its editor and the text beside it -- and every local write into its
   * shared text is stored, whoever made it. Typing in Monaco is stored
   * through `UserEdits` and the editors call `wrote` themselves; this is the
   * net under both, because an edit in the text beside a beat was seen
   * reaching the other tab and NOT being stored until this tab's next write.
   * A peer's edit arrives in a transaction that is not local, and is theirs
   * to store. `wrote` is debounced, so being told twice costs nothing.
   */
  $effect(() => {
    const room = params.opened.sharedText?.shared;
    if (!visual || !room?.ready || params.opened.readonly) return;
    const text = room.text;
    const stored = (_event: unknown, transaction: { local: boolean }) => {
      if (transaction.local) params.opened.sharedText?.wrote();
    };
    text.observe(stored);
    return () => text.unobserve(stored);
  });

  /** Put the text editor's cursor at `offset` and show it -- where the tree says to look. */
  const revealInText = (offset: number) => {
    const editor = params.opened.sharedText?.editor;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const position = model.getPositionAt(offset);
    editor.setPosition(position);
    editor.revealPositionInCenter(position);
    editor.focus();
  };
  /** Its own, for a panel mounted by something that keeps no sizes -- a test,
   *  or any other host of this component. */
  const alone = new TextSize("documents");
  let textSize = $derived(params.textSize ?? alone);

  /**
   * The problem this file is an answer to, for the files somebody wrote one
   * down for. Derived from the path rather than read once, so a file that is
   * renamed stops -- or starts -- carrying a header along with the name.
   */
  let problem = $derived(headerFor(params.opened.path));

  /**
   * Offered on every open file, not only when something looks wrong.
   *
   * The moment a person needs this is the moment they believe work has gone,
   * and that is the worst moment to go looking for where it lives. A line
   * that is always there costs one row and is already known when it matters.
   */
  let showingHistory = $state(false);

  /**
   * The terminal underneath, while there is one.
   *
   * Bound rather than reached for, because whether this file can be run is
   * the whole condition on the shortcut below: a `.py` file has a runner and
   * this holds it; anything else has none and this stays undefined.
   */
  let runner = $state<Runner>();

  /**
   * THE EDITOR AND THE TERMINAL, WITH A HANDLE BETWEEN THEM.
   *
   * They used to be two rows of a grid at `1fr` and `30%`, which is a share
   * of the panel decided here and unarguable from the outside: a student
   * reading a long traceback got a third of the height for it and no way to
   * ask for more, and one who had finished with the output could not get the
   * rows back for their code. A splitview is the same two boxes with the
   * boundary handed over -- drag it, or use the terminal's own button to put
   * it away and bring it back.
   *
   * The EDITOR is the one that grows: `LayoutPriority.High` with proportional
   * layout off means a panel that gets wider or a window that gets taller
   * gives the space to the code, and the terminal stays the height it was put
   * at. The opposite -- a terminal that grows with the window -- is how a log
   * ends up taking half the screen by the end of a lesson.
   */
  const panes = { document: documentPane, terminal: terminalPane };
  type Split = ViewAPI<"split", typeof panes>;

  /** The smallest the terminal goes: its own header, and nothing else.
   *  Scaled, because that header grows with the panel's text size and a
   *  36px floor under a 24px row clips the buttons off it. */
  const SHUT = 36;
  const shut = $derived(Math.round(SHUT * textSize.scale));

  /** The height it opens at, and the floor under that: a third of the panel,
   *  and never less than enough for a couple of lines of output. */
  const ROOMY = 0.3;
  const LEAST_USEFUL = 112;

  /** Undefined until the splitview has its first panel, which is what the
   *  terminal is added AFTER -- panels stack in the order they arrive. */
  let view = $state<Split>();
  let terminal = $state<ISplitviewPanel>();
  let collapsed = $state(false);

  /**
   * The height to put the terminal back at.
   *
   * Followed rather than recorded at the moment of collapsing, because the
   * splitter is draggable: somebody who drags it almost shut and then presses
   * the button should get back the height they last chose, not the one this
   * component would have picked for them.
   */
  let reopenAt = 0;

  const onSplit = async (api: Split) => {
    await api.addSnippetPanel(
      "document",
      {},
      {
        priority: LayoutPriority.High,
      },
    );
    view = api;
  };

  /**
   * The terminal comes and goes with the file's name.
   *
   * A `.py` renamed to `.txt` has nothing to run, and the panel goes; renamed
   * back, it returns. Only the terminal is added and removed -- the editor
   * stays mounted throughout, which is the whole reason this is one splitview
   * with a panel added rather than two different layouts. Remounting monaco
   * to rename a file would throw away the cursor, the scroll position and the
   * undo stack along with it.
   */
  $effect(() => {
    const api = view;
    const wanted = runnable;
    if (api === undefined) return;
    /** Read without subscribing: this effect is what SETS it, and a read that
     *  subscribed would schedule itself again on its own answer. */
    const held = untrack(() => terminal);

    if (!wanted) {
      if (held !== undefined) {
        api.removePanel(held);
        terminal = undefined;
      }
      return;
    }
    if (held !== undefined) return;

    let alive = true;
    void api
      .addSnippetPanel(
        "terminal",
        {},
        {
          size: Math.max(LEAST_USEFUL, Math.round(api.height * ROOMY)),
          minimumSize: untrack(() => shut),
          priority: LayoutPriority.Low,
        },
      )
      .then(({ panel }) => {
        if (!alive) return api.removePanel(panel);
        terminal = panel;
      })
      .catch(() => undefined);

    return () => {
      alive = false;
    };
  });

  /**
   * Whether the terminal is shut, answered by its height rather than by which
   * button was last pressed -- so dragging the splitter down to the header
   * turns the button into "open" without anybody telling it, and dragging it
   * back turns it round again.
   */
  $effect(() => {
    const panel = terminal;
    if (panel === undefined) return;
    const floor = shut;
    const settle = (height: number) => {
      collapsed = height <= floor + 1;
      if (!collapsed) reopenAt = height;
    };
    settle(panel.api.height);
    const bound = panel.api.onDidDimensionsChange(({ height }) =>
      settle(height),
    );
    return () => bound.dispose();
  });

  /** The floor follows the text size, or a terminal turned up for a lecture
   *  theatre is shut to a height its own buttons no longer fit in. */
  $effect(() => {
    const floor = shut;
    const panel = terminal;
    if (panel === undefined) return;
    panel.api.setConstraints({ minimumSize: floor });
    if (untrack(() => collapsed)) panel.api.setSize({ size: floor });
  });

  const collapse = (to: boolean) => {
    const panel = terminal;
    if (panel === undefined) return;
    panel.api.setSize({
      size: to ? shut : Math.max(reopenAt, LEAST_USEFUL),
    });
  };

  /**
   * The keys that run the file, for somebody whose hands are in the editor.
   *
   * SAVE RUNS IT. There is nothing to save -- what is typed is already in the
   * room and already what the kernel reads -- so ctrl/cmd+S is a key people
   * press out of habit that would otherwise offer to write the page to disk.
   * Shift+Enter is the other one those hands already know, from every
   * notebook they have used.
   *
   * ON THE EDITOR, not on the window: this is what somebody typing meant, and
   * a document being read or a question being written to the tutor is not.
   * Both are stopped as well as prevented -- prevented so the browser's save
   * dialog stays shut, stopped so the workbench underneath does not also act
   * on a key that has already been answered here.
   */
  $effect(() => {
    const editor = params.opened.sharedText?.editor;
    const mounted = runner;
    if (editor === undefined || mounted === undefined) return;
    const bound = editor.onKeyDown((event) => {
      const key = event.browserEvent.key;
      const saving =
        (event.ctrlKey || event.metaKey) && key.toLowerCase() === "s";
      /** Plain shift: ctrl+shift+enter is the editor's own, and stays it. */
      const asked =
        event.shiftKey && key === "Enter" && !event.ctrlKey && !event.metaKey;
      if (!saving && !asked) return;
      event.preventDefault();
      event.stopPropagation();
      /** Refused while a run is going -- see `run` in `Runner.svelte`. */
      void mounted.run();
    });
    return () => bound.dispose();
  });
</script>

<!--
  ONE PANEL, WHICHEVER WAY THE FILE TURNS OUT.

  The toolbar is drawn before anything knows what the file holds, so nothing
  moves underneath the pointer when the content arrives -- and so the slider
  is in the same place on a picture as it is on a program.
-->
<div
  bind:this={panelElement}
  class="panel"
  data-region="file"
  data-text-scale
  style:--wsfs-text-scale={textSize.scale}
>
    <!-- Chrome: this row is about the file rather than part of it, and a
       history offer at 35px would take the rows the code needs. -->
    <div
      class="flex shrink-0 items-center gap-1 border-b pr-2"
      data-region="file-toolbar"
      data-text-scale="chrome"
    >
      {#if params.opened.sharedText}
        <button
          type="button"
          class="text-muted-foreground hover:bg-muted/60 flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-xs"
          data-region="history-offer"
          onclick={() => (showingHistory = true)}
        >
          <HistoryIcon class="size-3.5 shrink-0" />
          <span class="truncate">
            Missing something, or want to see how this looked before?
            <span class="underline underline-offset-2">
              Open this file's history
            </span>
          </span>
        </button>
      {:else}
        <span class="min-w-0 flex-1"></span>
      {/if}
      <!--
      THE SYNC STATE SITS IN THE CHROME ROW, not over the code.

      It has to be visible at the moment somebody notices their file change,
      and it must not itself move the file to say so -- this row is on screen
      either way, so nothing it does costs the editor a line. It reads as
      chrome rather than as an alarm on purpose: the floating `trouble` notice
      below is what interrupts, and this is what is simply always true.
    -->
      <SyncState
        room={params.opened.sharedText?.shared ??
          params.opened.sharedText?.opening}
      />

      <!--
      OFFERED HERE AS WELL AS ON THE TAB.

      Double-clicking the tab is the gesture people bring with them from every
      other editor, and it is also invisible: nothing on screen says it is
      there. This button says it, and it is the way BACK for somebody who
      arrived by the gesture -- with the tree and the tutor hidden, the tab is
      still on screen, but a person who does not know what they double-clicked
      is a person looking for a button.
    -->

      {#if params.opened.sharedText && (!visual || showingBoardText)}
        <!-- One setting for every editor, so it sits in each file's toolbar
           rather than being hunted for elsewhere. See `features.svelte.ts`. -->
        <label
          class="text-muted-foreground hover:text-foreground flex shrink-0 cursor-pointer items-center gap-1.5 px-1 text-xs select-none"
          title="Completions as you type, and help when you hover"
          data-region="language-features"
        >
          <input
            type="checkbox"
            class="accent-primary size-3.5 cursor-pointer"
            data-region="language-features-toggle"
            checked={Editor.languageFeatures.enabled}
            onchange={(event) =>
              (Editor.languageFeatures.enabled = event.currentTarget.checked)}
          />
          Language features
        </label>
      {/if}
      {#if dialect && params.opened.sharedText}
        <Button
          size="icon-xs"
          variant="ghost"
          class="shrink-0"
          aria-pressed={showingStructure}
          title={showingStructure ? "Hide the structure of this file" : "Show the structure of this file beside the text"}
          onclick={() => (showingStructure = !showingStructure)}
          data-region="structure-toggle"
        >
          <ListTree />
        </Button>
      {/if}
      {#if opensIn && params.opened.sharedText}
        <Button
          size="icon-xs"
          variant="ghost"
          class="shrink-0"
          aria-pressed={showingBoardText}
          title={!board
            ? showingBoardText
              ? `Hide this ${opensIn.name}'s text`
              : `Show this ${opensIn.name}'s text beside it -- the JSON it is`
            : showingBoardText
              ? "Hide this board's text"
              : "Show this board's text beside it -- the JSON the drawing is made of"}
          onclick={() => (showingBoardText = !showingBoardText)}
          data-region="board-text-toggle"
        >
          <Braces />
        </Button>
      {/if}
      {#if !visual || showingBoardText}
        <TextSizeSlider size={textSize} label="File text size" />
      {/if}
      {#if params.maximized}
        {@const on = params.maximized.on}
        <Button
          size="icon-xs"
          variant="ghost"
          class="shrink-0"
          aria-pressed={on}
          title={on
            ? "Show the explorer and the tutor again (or double-click the tab)"
            : "Give the editor the whole workspace (or double-click the tab)"}
          onclick={params.maximized.toggle}
          data-region="maximize"
        >
          {#if on}
            <Minimize />
          {:else}
            <Maximize />
          {/if}
        </Button>
      {/if}
    </div>

    {#if params.opened.sharedText}
      <History
        workspace={params.workspace}
        entry={params.opened.id}
        path={params.opened.path}
        bind:open={showingHistory}
      />
    {/if}

    {#if board}
      {@const room = params.opened.sharedText?.shared}
      <div class="body">
        <!--
          Only once the room is open: the board reads and writes the room's
          text, and before that there is no shared text for it to be a view of
          -- drawing on an unsynchronised document would write a new, empty
          board over the real one.
        -->
        {#if room?.ready && params.opened.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                <BoardView
                  entry={params.opened.id}
                  path={params.opened.path}
                  text={room.text}
                  awareness={room.awareness as never}
                  wrote={() => params.opened.sharedText?.wrote()}
                  readonly={params.opened.readonly}
                  assets={params.workspace.assets}
                  reveal={(offset) => {
                    showingBoardText = true;
                    // Once the editor is mounted beside it.
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
              {/key}
            </div>
            {#if showingBoardText}
              <div class="board-text" data-region="board-text">
                <Editor.Component
                  {...params.opened.sharedText.props}
                  file={params.opened.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else if params.opened.sharedText?.shared?.replaced}
          <p class="text-destructive p-4 text-sm" data-region="replaced">
            Somebody wrote {params.opened.sharedText.shared.replaced.mime} over this board.
          </p>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening the board…</p>
        {/if}
      </div>
    {:else if notebook}
      {@const room = params.opened.sharedText?.shared}
      <div class="body">
        {#if room?.ready && params.opened.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                <NotebookView
                  text={room.text}
                  readonly={params.opened.readonly}
                  wrote={() => params.opened.sharedText?.wrote()}
                  run={runCell}
                  kernel={kernelName}
                  entry={params.opened.id}
                  path={params.opened.path}
                  assets={params.workspace.assets}
                  reveal={(offset) => {
                    showingBoardText = true;
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
              {/key}
            </div>
            {#if showingBoardText}
              <div class="board-text" data-region="notebook-text">
                <Editor.Component
                  {...params.opened.sharedText.props}
                  file={params.opened.sharedText.file}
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
      {@const room = params.opened.sharedText?.shared}
      <div class="body">
        {#if room?.ready && params.opened.sharedText}
          <div class="board-document">
            <div class="board-pane">
              {#key room}
                {@const DocumentEditor = opensIn.editor}
                <DocumentEditor
                  entry={params.opened.id}
                  path={params.opened.path}
                  text={room.text}
                  readonly={params.opened.readonly}
                  wrote={() => params.opened.sharedText?.wrote()}
                  reveal={(offset: number) => {
                    showingBoardText = true;
                    requestAnimationFrame(() => revealInText(offset));
                  }}
                />
              {/key}
            </div>
            {#if showingBoardText}
              <div class="board-text" data-region="document-text">
                <Editor.Component
                  {...params.opened.sharedText.props}
                  file={params.opened.sharedText.file}
                  size={textSize.px(EDITOR)}
                />
              </div>
            {/if}
          </div>
        {:else}
          <p class="text-muted-foreground p-4 text-sm">Opening…</p>
        {/if}
      </div>
    {:else if binary}
      <div class="body">
        {#if params.opened.sharedText?.shared?.replaced}
          <p
            class="bg-destructive/10 text-destructive border-destructive/30 shrink-0 border-b px-3 py-2 text-sm"
            data-region="replaced"
          >
            Somebody wrote {params.opened.sharedText.shared.replaced.mime} over this
            file. What you were editing is no longer what it holds.
          </p>
        {/if}
        <!-- The preview fills what the notice above it left, rather than the
           whole panel: `h-full` under a row that is also in the panel is a
           panel and a bit, and the bottom of the picture goes off the end. -->
        <div class="min-h-0 flex-1">
          <Preview path={params.opened.path} held={binary} />
        </div>
      </div>
    {:else if params.opened.sharedText}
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
          {#if params.opened.sharedText.shared?.trouble}
            {@const trouble = params.opened.sharedText.shared.trouble}
            <p
              class="pointer-events-none absolute top-2 right-2 z-[100] rounded-md border px-2 py-1 text-xs shadow-sm {trouble.passing
                ? 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400'
                : 'bg-destructive/10 text-destructive border-destructive/30'}"
              data-region="trouble"
            >
              {trouble.says} — what you type is kept, and goes when it can.
            </p>
          {/if}
          <SplitView
            orientation={Orientation.VERTICAL}
            proportionalLayout={false}
            snippets={panes}
            onReady={({ api }) => void onSplit(api)}
          />
        </div>
      </div>
    {:else}
      <p class="text-muted-foreground p-4 text-sm">
        Opening {params.opened.path}…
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
  {#if params.opened.sharedText}
    <!-- `props` is everything the editor was configured with and the file is
         the one thing that differs per panel. Spreading is what makes
         `onEditor` reach anybody -- it was being carried this far and dropped.
         `size` comes after it because the panel's slider outranks whatever
         the workspace configured every editor with. -->
    {@const room = params.opened.sharedText.shared}
    <div class="document">
      <div class="text-editor">
        <Editor.Component
          {...params.opened.sharedText.props}
          file={params.opened.sharedText.file}
          size={textSize.px(EDITOR)}
        />
      </div>
      <!--
        Only once the room is open: the tree reads and writes the room's
        `Y.Text`, and before that there is no shared text to be a view of.
      -->
      {#if dialect && showingStructure && room?.ready}
        <div class="structure">
          {#key room}
            <JsonTree
              text={room.text}
              {dialect}
              readonly={params.opened.readonly}
              wrote={() => params.opened.sharedText?.wrote()}
              reveal={revealInText}
            />
          {/key}
        </div>
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet terminalPane(_pane: PanelProps<"split", {}>)}
  {#if params.opened.sharedText}
    <Runner
      bind:this={runner}
      kernelPool={params.kernelPool}
      cppRunner={params.cppRunner}
      shared={params.opened.sharedText}
      runs={params.runs}
      {collapsed}
      onCollapse={collapse}
      onFinished={params.onFinished}
      onRun={params.onRun}
    />
  {/if}
{/snippet}

<style>
  /*
   * The text and, for a JSON file, its structure: side by side, the text
   * taking what the structure leaves. The structure is a fixed share rather
   * than a second resizable pane, so that opening a JSON file does not move
   * the splitter people already set between the editor and the terminal.
   */
  .document {
    display: flex;
    height: 100%;
    min-height: 0;
  }
  .text-editor {
    flex: 1;
    min-width: 0;
    height: 100%;
  }
  /*
   * A board and, when asked for, its text: the drawing takes what the text
   * leaves, like a JSON file's text and its structure the other way round.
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
  .structure {
    width: clamp(16rem, 40%, 32rem);
    flex-shrink: 0;
    height: 100%;
    border-left: 1px solid var(--border);
    overflow: hidden;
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
  {@const mounted = h.panel("exercise.py")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...mounted.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.settled();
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
  {@const mounted = h.panel("exercise.py")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...mounted.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.settled();
    const opened = h.heightOf(pocket.panel, "runner");
    await capture(pocket.panel, "open");

    await user.click(h.mustFind(pocket.panel, "run-collapse"));
    await h.sleep(300);

    const shut = h.heightOf(pocket.panel, "runner");
    note(`${opened}px open, ${shut}px shut`);
    await capture(pocket.panel, "shut");

    expect(shut).toBeLessThan(opened);
    expect(shut).toBeGreaterThan(0);
    expect(h.mustFind(pocket.panel, "outputs").hidden).toBe(true);

    await user.click(h.mustFind(pocket.panel, "run-collapse"));
    await h.sleep(300);

    const reopened = h.heightOf(pocket.panel, "runner");
    note(`${reopened}px reopened`);
    await capture(pocket.panel, "reopened");

    expect(reopened).toBeGreaterThan(shut);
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
  {@const mounted = h.panel("exercise.py", (to) => (pocket.hidden = to))}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...mounted.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.settled();
    const button = h.mustFind(pocket.panel, "maximize");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    await user.click(button);
    await h.frames(2);

    note(`asked to hide the neighbours: ${pocket.hidden}`);
    await capture(pocket.panel);

    expect(mounted.maximized.on).toBe(true);
    expect(pocket.hidden).toBe(true);
    expect(h.mustFind(pocket.panel, "maximize").getAttribute("aria-pressed")).toBe(
      "true",
    );

    await user.click(h.mustFind(pocket.panel, "maximize"));
    await h.frames(2);

    expect(mounted.maximized.on).toBe(false);
    expect(pocket.hidden).toBe(false);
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
  {@const mounted = h.panel("notes.txt")}
  <!-- A definite height: the panel splits what it is given, and a page has
       none to give an element sized by percentage. -->
  <div bind:this={pocket.panel} style="height: 480px; width: 100%">
    <FileView {...mounted.props} />
  </div>
  {test(async ({ expect, note, capture, user }) => {
    await h.settled();
    note(`${h.sashesIn(pocket.panel).length} handle(s)`);
    await capture(pocket.panel);

    expect(h.regionIn(pocket.panel, "runner")).toBe(null);
    expect(h.sashesIn(pocket.panel).length).toBe(0);
  })}
{/snippet}
