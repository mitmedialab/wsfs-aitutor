<!--
  @component
  A `.ipynb` file, open: its cells, each edited where it stands.

  A view of the file's TEXT -- the shared `Y.Text` its room holds and
  Monaco edits -- read and written by `model.ts`. A keystroke in a cell is
  that keystroke in the file, so two people typing in one cell both keep
  what they typed; a cell's outputs are written whole when it runs.

  The cell editors are plain text areas rather than Monaco: one Monaco per
  cell is heavy, and Monaco here needs services that are only running once
  some file's editor has started them. The file's own text, in Monaco, can
  be shown beside the notebook.
-->
<script lang="ts">
  import type * as Y from "yjs";
  import { onDestroy, onMount, untrack } from "svelte";
  import Play from "@lucide/svelte/icons/play";
  import Up from "@lucide/svelte/icons/arrow-up";
  import Down from "@lucide/svelte/icons/arrow-down";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Plus from "@lucide/svelte/icons/plus";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import { Button } from "../../components/ui/button";
  import { characterEdit } from "../../json/compile";
  import { objectUrlFor } from "../whiteboard/assets";
  import { NotebookText, type Cell, type Output } from "./model";
  import { bareBase64, coalesce, fromKernel, holdOutputs, holdingOf, isBinary, type Get, type Put } from "./outputs";
  import { notebookHandle } from "./tutor";
  import { holdFocus } from "../../documents/focus";
  import { documents, pictureOf, readThenEdit } from "../../documents/registry.svelte";

  /** What runs a cell: the code, and where its outputs go as they come. Undefined when nothing can. */
  export type Run = (code: string, output: (output: Output) => void) => Promise<{ ok: boolean }>;

  type Props = {
    /** The file's text, in its room. */
    text: Y.Text;
    /** Show the cells without letting them change; nothing can be run. */
    readonly?: boolean;
    /** Called after every write, so the file gets stored. */
    onWrite?: () => void;
    /** Runs a cell's code. Without it there is no Run button. */
    run?: Run;
    /** Show this offset in the file's text -- where a problem is. */
    reveal?: (offset: number) => void;
    /**
     * The workspace's blob store: pictures and long output go there, and the
     * file keeps a reference (`outputs.ts`). Without one, outputs are written
     * whole.
     */
    assets?: { put: Put; get: Get };
    /** Which kernel `run` runs in, so a run is marked with it -- and runs from other kernels are said. */
    kernel?: string;
    /**
     * The file's id, for the tutor: with `path`, and unless read-only, the
     * notebook is offered to it as a document it can read and edit.
     */
    entry?: string;
    /** The file's path in the workspace. See `entry`. */
    path?: string;
  };

  let { text, readonly = false, onWrite, run, reveal, assets, kernel, entry, path }: Props = $props();

  // Once: the panel mounts a new view for a new room (`{#key}`), and readonly does not change under one.
  const notebook = new NotebookText(untrack(() => text), {
    readonly: untrack(() => readonly),
    onWrite: () => onWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let cells = $state.raw<Cell[]>(notebook.cells);
  let reading = $state.raw(notebook.reading);
  /** Cells running here, and what they have printed so far. */
  let runningOutputs = $state<Record<string, Output[]>>({});
  let count = 0;

  /** Each cell's text area, so what somebody else typed is in it before the next keystroke here. */
  const areas = new Map<string, HTMLTextAreaElement>();

  const fit = (area: HTMLTextAreaElement) => {
    // Hidden -- a tab in the background -- it measures nothing: fitted again when it shows (`refit`).
    if (area.offsetParent === null) return;
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight + 2}px`;
  };

  /**
   * Every text area fitted again when the view changes size -- which is
   * when it comes back from being a hidden tab, where what somebody else
   * typed meanwhile was fitted to nothing and left a sliver.
   */
  const refit = () => {
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => root?.querySelectorAll("textarea").forEach((area) => fit(area)));
    observer.observe(root);
    return () => observer.disconnect();
  };

  /**
   * Put what the text now says into a cell's area AT ONCE, keeping the
   * caret where it was relative to the text around it. At once, because
   * the model reads at once: a keystroke is written as the difference
   * between the area and the file, and an area behind the file would write
   * somebody else's typing away.
   */
  /**
   * What each cell's box showed before its latest keystroke: the keystroke
   * is made on what the file says now (`setSource`'s `previousSource`), so a box that
   * was behind the file deletes none of what it had not shown yet.
   */
  const shownSources = new WeakMap<HTMLTextAreaElement, string>();

  const sync = (area: HTMLTextAreaElement, source: string) => {
    shownSources.set(area, source);
    if (area.value === source) return;
    const change = characterEdit(0, area.value, source);
    const mapOffset = (at: number) =>
      at <= change.offset
        ? at
        : at >= change.offset + change.length
          ? at + change.content.length - change.length
          : change.offset + change.content.length;
    const focused = document.activeElement === area;
    const [start, stop] = [area.selectionStart, area.selectionEnd];
    area.value = source;
    if (focused) area.setSelectionRange(mapOffset(start), mapOffset(stop));
    fit(area);
  };

  const unsubscribe = notebook.subscribe(() => {
    cells = notebook.cells;
    reading = notebook.reading;
    for (const cell of cells) {
      const area = areas.get(cell.id);
      if (area) sync(area, cell.source);
    }
  });

  let root = $state<HTMLElement>();
  // For the tutor: the notebook as text, in words and as a picture, and edits through the notebook's own operations.
  const handle = untrack(() =>
    entry && path && !readonly
      ? readThenEdit(notebookHandle(notebook, { entry, path, text, picture: () => pictureOf(root) }))
      : undefined,
  );

  onMount(() => refit());
  onMount(() => (root ? holdFocus(root) : undefined));
  onMount(() => {
    if (!readonly && text.toString().trim() === "") notebook.begin();
    if (handle) documents.register(handle);
    // Which document the person is working in: what the tutor is asked about.
    root?.addEventListener("pointerdown", markHandleActive, true);
    root?.addEventListener("focusin", markHandleActive, true);
  });
  onDestroy(() => {
    unsubscribe();
    if (handle) {
      documents.unregister(handle.entry, handle);
      handle.destroy();
    }
    notebook.destroy();
  });
  const markHandleActive = () => handle && documents.markActive(handle.entry);

  /** A cell's text area: filled once, then kept in step by `sync` and written from by `input`. */
  const area = (node: HTMLTextAreaElement, cell: Cell) => {
    node.value = cell.source;
    shownSources.set(node, cell.source);
    node.dataset.focusKey = `source:${cell.id}`;
    areas.set(cell.id, node);
    requestAnimationFrame(() => fit(node));
    return {
      destroy: () => {
        if (areas.get(cell.id) === node) areas.delete(cell.id);
      },
    };
  };

  const writeInput = (cell: Cell, node: HTMLTextAreaElement) => {
    if (!notebook.setSource(cell.id, node.value, shownSources.get(node))) {
      // Held, or gone: what the file says goes back in.
      const now = notebook.cells.find((one) => one.id === cell.id);
      if (now) sync(node, now.source);
    }
    // What the box shows is what the next keystroke is made on; the rest of the file comes in as it is read.
    else shownSources.set(node, node.value);
    fit(node);
  };

  const keydown = (event: KeyboardEvent, cell: Cell) => {
    const node = event.currentTarget as HTMLTextAreaElement;
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      node.setRangeText("    ", node.selectionStart, node.selectionEnd, "end");
      writeInput(cell, node);
    } else if (event.key === "Enter" && event.shiftKey && cell.kind === "code") {
      event.preventDefault();
      void execute(cell);
    }
  };

  const execute = async (cell: Cell) => {
    if (!run || readonly || runningOutputs[cell.id] !== undefined) return;
    const outputs: Output[] = [];
    runningOutputs[cell.id] = outputs;
    try {
      await run(cell.source, (output) => {
        outputs.push(fromKernel(output));
        runningOutputs[cell.id] = [...outputs];
      });
    } catch (reason) {
      outputs.push({ output_type: "error", ename: "Error", evalue: String(reason), traceback: [] });
    } finally {
      count++;
      // Still shown from `runningOutputs` while the bytes go to the store.
      const storedOutputs = assets ? await holdOutputs(outputs, assets.put).catch(() => coalesce(outputs)) : coalesce(outputs);
      notebook.setOutputs(cell.id, storedOutputs, count, kernel ? { kernel, at: new Date().toISOString() } : undefined);
      delete runningOutputs[cell.id];
    }
  };

  /** Text from an output's multiline string, as Jupyter keeps it: a string or a list of them. */
  const joinText = (value: unknown) => (Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "");
  const ANSI = /\u001b\[[0-9;]*m/g;

  /** Held text somebody asked to see, by digest. */
  let fetchedTexts = $state<Record<string, string>>({});
  const show = async (digest: string) => {
    if (!assets) return;
    try {
      fetchedTexts[digest] = await (await assets.get(digest)).text();
    } catch {
      fetchedTexts[digest] = "(could not be fetched from the workspace)";
    }
  };

  const add = (after: string | undefined, kind: Cell["kind"]) => {
    const id = notebook.addCell(after, kind);
    if (id) requestAnimationFrame(() => areas.get(id)?.focus());
  };
</script>

{#snippet outputsOf(list: Output[])}
  {#each coalesce(list) as output, index (index)}
    {#if output.output_type === "stream"}
      <pre class="output" class:err={output.name === "stderr"} data-region="cell-output">{joinText(output.text)}</pre>
    {:else if output.output_type === "error"}
      <pre class="output err" data-region="cell-output">{output.ename}: {output.evalue}{"\n"}{joinText(
          (output.traceback as string[] | undefined)?.join("\n"),
        ).replace(ANSI, "")}</pre>
    {:else}
      {@const data = (output.data ?? {}) as Record<string, unknown>}
      {@const holding = holdingOf(output)}
      {@const picture = Object.entries(holding?.held ?? {}).find(([mime]) => isBinary(mime) && mime.startsWith("image/"))}
      {@const long = Object.entries(holding?.held ?? {}).find(([mime]) => !isBinary(mime))}
      {#if picture && assets}
        {#await objectUrlFor(assets, picture[1].digest)}
          <div class="figure placeholder" data-region="cell-output">loading figure…</div>
        {:then url}
          {#if url}
            <img class="figure" alt="output" src={url} data-region="cell-output" data-digest={picture[1].digest} />
          {:else}
            <pre class="output" data-region="cell-output">{joinText(data["text/plain"])}</pre>
          {/if}
        {/await}
      {:else if long && assets}
        {#if fetchedTexts[long[1].digest] !== undefined}
          <pre class="output" class:err={holding?.stream === "stderr"} data-region="cell-output">{fetchedTexts[long[1].digest]}</pre>
        {:else}
          <button type="button" class="more" data-region="cell-output-more" onclick={() => show(long[1].digest)}
            >{joinText(data["text/plain"])} — show it</button
          >
        {/if}
      {:else if typeof data["image/png"] === "string"}
        <img class="figure" alt="output" src={`data:image/png;base64,${bareBase64(data["image/png"])}`} data-region="cell-output" />
      {:else if data["text/plain"] !== undefined}
        <pre class="output" data-region="cell-output">{joinText(data["text/plain"])}</pre>
      {/if}
    {/if}
  {/each}
{/snippet}

{#snippet adder(after: string | undefined)}
  {#if !readonly}
    <div class="adder" data-region="cell-adder">
      <Button size="xs" variant="ghost" onclick={() => add(after, "code")} data-region="add-code">
        <Plus class="size-3" /> Code
      </Button>
      <Button size="xs" variant="ghost" onclick={() => add(after, "markdown")} data-region="add-markdown">
        <Plus class="size-3" /> Text
      </Button>
    </div>
  {/if}
{/snippet}

<div class="notebook" data-region="notebook" bind:this={root}>
  {#if reading.status === "not-a-notebook" || reading.problems.length > 0}
    <button
      type="button"
      class="notice flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
      data-region="notebook-problem"
      title="Show it in the text"
      onclick={() => reading.problems[0] && reveal?.(reading.problems[0].offset)}
    >
      <Alert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        {#if reading.status === "not-a-notebook"}
          This file's text is not a notebook right now{reading.problems[0]
            ? ` (line ${reading.problems[0].line}: ${reading.problems[0].message})`
            : ""}. The cells show how they last were.
        {:else}
          The file's text has a problem on line {reading.problems[0].line}: {reading.problems[0].message}. Cells it
          touches show how they last were until it is fixed.
        {/if}
      </span>
    </button>
  {/if}
  <div class="cells">
    {@render adder(undefined)}
    {#each cells as cell, index (cell.id)}
      <section
        class="cell"
        class:held={cell.held}
        data-region="cell"
        data-cell={cell.id}
        data-kind={cell.kind}
        data-index={index}
      >
        <div class="gutter">
          {#if cell.kind === "code"}
            <span class="count" data-region="cell-count">[{runningOutputs[cell.id] ? "*" : (cell.count ?? " ")}]</span>
          {/if}
        </div>
        <div class="body">
          <div class="bar">
            <select
              class="kind"
              value={cell.kind}
              disabled={readonly || cell.held}
              onchange={(event) => notebook.setKind(cell.id, event.currentTarget.value as Cell["kind"])}
              data-region="cell-kind"
            >
              <option value="code">Code</option>
              <option value="markdown">Text</option>
              <option value="raw">Raw</option>
            </select>
            {#if cell.held}<span class="text-xs text-amber-600" data-region="cell-held">being edited in the text</span>{/if}
            <span class="grow"></span>
            {#if cell.kind === "code" && run}
              <Button
                size="icon-xs"
                variant="ghost"
                title="Run this cell (Shift+Enter)"
                disabled={readonly || runningOutputs[cell.id] !== undefined}
                onclick={() => execute(cell)}
                data-region="cell-run"><Play /></Button
              >
            {/if}
            <Button
              size="icon-xs"
              variant="ghost"
              title="Move up"
              disabled={readonly || index === 0}
              onclick={() => notebook.moveCell(cell.id, -1)}
              data-region="cell-up"><Up /></Button
            >
            <Button
              size="icon-xs"
              variant="ghost"
              title="Move down"
              disabled={readonly || index === cells.length - 1}
              onclick={() => notebook.moveCell(cell.id, 1)}
              data-region="cell-down"><Down /></Button
            >
            <Button
              size="icon-xs"
              variant="ghost"
              title="Delete this cell"
              disabled={readonly || cells.length === 1}
              onclick={() => notebook.removeCell(cell.id)}
              data-region="cell-delete"><Trash /></Button
            >
          </div>
          <textarea
            class="source"
            class:prose={cell.kind !== "code"}
            spellcheck={cell.kind !== "code"}
            readonly={readonly || cell.held}
            rows="1"
            use:area={cell}
            oninput={(event) => writeInput(cell, event.currentTarget)}
            onkeydown={(event) => keydown(event, cell)}
            data-region="cell-source"
          ></textarea>
          {#if cell.kind === "code"}
            <div class="outputs" data-region="cell-outputs">
              {@render outputsOf(runningOutputs[cell.id] ?? cell.outputs)}
            </div>
            {#if !runningOutputs[cell.id] && kernel && cell.runMark && cell.runMark.kernel !== kernel && cell.outputs.length > 0}
              <p class="elsewhere" data-region="cell-ran-elsewhere" title={cell.runMark.at ? `Ran ${new Date(cell.runMark.at).toLocaleString()}` : undefined}>
                These outputs are from another session's kernel. What that run defined is not defined in yours until you
                run the cell here.
              </p>
            {/if}
          {/if}
        </div>
      </section>
      {@render adder(cell.id)}
    {/each}
  </div>
</div>

<style>
  .notebook {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    width: 100%;
  }
  .cells {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 0.5rem 0.75rem 2rem;
  }
  .cell {
    display: flex;
    gap: 0.25rem;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    margin: 0.125rem 0;
    background: var(--color-card, transparent);
  }
  .cell:focus-within {
    border-color: var(--color-primary, #2563eb);
  }
  .cell.held {
    border-color: var(--color-amber-500, #f59e0b);
  }
  .gutter {
    width: 2.75rem;
    flex-shrink: 0;
    padding: 2rem 0 0 0.25rem;
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .body {
    flex: 1;
    min-width: 0;
    padding: 0.25rem 0.5rem 0.5rem 0;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 0.125rem;
  }
  .grow {
    flex: 1;
  }
  .kind {
    font-size: 0.75rem;
    background: transparent;
    border: none;
    color: var(--color-muted-foreground, #6b7280);
  }
  .source {
    width: 100%;
    resize: none;
    overflow: hidden;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    padding: 0.375rem 0.5rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.8125rem;
    line-height: 1.4;
    background: var(--color-muted, #f9fafb);
    color: inherit;
    tab-size: 4;
  }
  .source.prose {
    font-family: inherit;
    font-size: 0.875rem;
    background: transparent;
  }
  .outputs:empty {
    display: none;
  }
  .output {
    margin: 0.25rem 0 0;
    white-space: pre-wrap;
    font-family: ui-monospace, monospace;
    font-size: 0.8125rem;
  }
  .output.err {
    color: var(--color-destructive, #dc2626);
  }
  .figure {
    max-width: 100%;
    margin-top: 0.25rem;
  }
  .figure.placeholder {
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .more {
    margin-top: 0.25rem;
    font-family: ui-monospace, monospace;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
    text-decoration: underline dotted;
  }
  .elsewhere {
    margin: 0.25rem 0 0;
    font-size: 0.6875rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .adder {
    display: flex;
    justify-content: center;
    gap: 0.25rem;
    opacity: 0.35;
    height: 1.5rem;
  }
  .adder:hover,
  .adder:focus-within {
    opacity: 1;
  }
  .notice {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
</style>
