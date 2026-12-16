<!--
  @component
  One tool the tutor used, as it appears in the conversation.

  - `show_graph`: a live Desmos graph, with "Add to board".
  - `run_python`: the figures it drew, with "Add to board", and the code
    folded away underneath.
  - a board tool: a short line saying what changed.

  "Add to board" shows only while a board is open.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { boards, loadDesmos } from "../whiteboard";
  import type { Workspace } from "../wsfs/";
  import type { Part } from "./conversation.svelte";

  type Props = {
    /** The tool call, and its result once the tutor has it. */
    part: Extract<Part, { type: "tool" }>;
    /** Where a `run_python` call's figures are stored. Without it they are not shown. */
    workspace?: Workspace;
  };
  let { part, workspace }: Props = $props();

  const PALETTE = ["#c74440", "#2d70b3", "#388c46", "#6042a6", "#fa7e19", "#000000"];

  let added = $state<string>();
  const canAdd = $derived(boards.current !== undefined);

  // -- show_graph --------------------------------------------------------------

  let host = $state<HTMLDivElement>();
  let calculator: any;
  let graphFailed = $state<string>();

  /**
   * MADE ONCE THE CARD HAS A WIDTH, and told whenever it changes. A Desmos
   * calculator measures its box when it is made: made while the answer was
   * still an empty, zero-width bubble, it drew at no width and then -- when
   * the bubble filled out -- kept that scale and showed a zoomed-in sliver.
   */
  onMount(() => {
    if (part.name !== "show_graph" || !host) return;
    let made = false;
    const observer = new ResizeObserver(() => {
      if (!host || host.clientWidth < 40) return;
      if (made) return calculator?.resize();
      made = true;
      void loadDesmos()
        .then((Desmos) => {
          if (!host) return;
          calculator = Desmos.GraphingCalculator(host, {
            keypad: false,
            settingsMenu: false,
            expressionsCollapsed: true,
            border: false,
          });
          const expressions: any[] = part.input.expressions ?? [];
          expressions.forEach((expression, i) =>
            calculator.setExpression({
              color: PALETTE[i % PALETTE.length],
              ...expression,
              id: expression.id ?? `e${i + 1}`,
            }),
          );
          const v = part.input.viewport;
          if (v)
            calculator.setMathBounds({
              left: v.xmin,
              right: v.xmax,
              bottom: v.ymin,
              top: v.ymax,
            });
        })
        .catch((reason) => (graphFailed = String(reason)));
    });
    observer.observe(host);
    return () => observer.disconnect();
  });
  onDestroy(() => calculator?.destroy());

  const addGraph = async () => {
    const board = boards.current;
    if (!board || !calculator) return;
    // What is on screen now, including anything the student changed.
    await board.add(
      [{ kind: "desmos", state: calculator.getState(), title: part.input.title ?? "" }],
      "student",
    );
    added = board.path;
  };

  // -- run_python ---------------------------------------------------------------

  const figures = $derived(
    ((part.result?.data as { figures?: string[] } | null | undefined)?.figures ?? []) as string[],
  );
  let urls = $state<Record<string, string>>({});
  $effect(() => {
    for (const digest of figures) {
      if (urls[digest] || !workspace) continue;
      void workspace.assets
        .get(digest)
        .then((blob) => (urls = { ...urls, [digest]: URL.createObjectURL(blob) }))
        .catch(() => undefined);
    }
  });

  const addFigure = async (digest: string) => {
    const board = boards.current;
    if (!board) return;
    await board.add([{ kind: "image", image: digest, caption: part.input.caption ?? "" }], "student");
    added = board.path;
  };

  // -- the board ------------------------------------------------------------------

  const said: Record<string, string> = {
    view_board: "Looked at the board",
    add_to_board: "Added to the board",
    update_board_items: "Changed the board",
    delete_board_items: "Removed from the board",
    update_desmos_graph: "Changed a graph on the board",
    view_document: "Looked at your document",
    edit_document: "Changed your document",
  };
  const doing: Record<string, string> = {
    view_board: "Looking at the board…",
    add_to_board: "Adding to the board…",
    update_board_items: "Changing the board…",
    delete_board_items: "Removing from the board…",
    update_desmos_graph: "Changing a graph…",
    run_python: "Running Python…",
    view_document: "Looking at your document…",
    edit_document: "Changing your document…",
  };
</script>

{#if part.name === "show_graph"}
  <figure class="my-2 w-full shrink-0 overflow-hidden rounded-md border" data-region="tool-graph">
    {#if part.input.title}
      <figcaption class="text-muted-foreground border-b px-2 py-1 text-xs">
        {part.input.title}
      </figcaption>
    {/if}
    {#if graphFailed}
      <p class="text-destructive p-2 text-xs">{graphFailed}</p>
    {:else}
      <div bind:this={host} class="h-64 w-full"></div>
    {/if}
    <div class="flex items-center gap-2 border-t px-2 py-1">
      <button
        type="button"
        class="hover:bg-muted rounded border px-2 py-0.5 text-xs disabled:opacity-50"
        disabled={!canAdd}
        title={canAdd ? "Put this graph on your whiteboard" : "Open a .board file to add this to it"}
        onclick={addGraph}
        data-region="tool-graph-add"
      >
        Add to board
      </button>
      {#if added}
        <span class="text-muted-foreground text-xs">Added to {added.split("/").at(-1)}</span>
      {/if}
    </div>
  </figure>
{:else if part.name === "run_python"}
  <div class="my-2 w-full shrink-0 rounded-md border" data-region="tool-python">
    {#if !part.result}
      <p class="text-muted-foreground p-2 text-xs">{doing.run_python}</p>
    {/if}
    {#each figures as digest (digest)}
      <figure class="border-b last:border-b-0">
        {#if urls[digest]}
          <img src={urls[digest]} alt={part.input.caption ?? "figure"} class="w-full" />
        {/if}
        <div class="flex items-center gap-2 px-2 py-1">
          <span class="text-muted-foreground min-w-0 flex-1 truncate text-xs">
            {part.input.caption ?? ""}
          </span>
          <button
            type="button"
            class="hover:bg-muted rounded border px-2 py-0.5 text-xs disabled:opacity-50"
            disabled={!canAdd}
            title={canAdd ? "Put this figure on your whiteboard" : "Open a .board file to add this to it"}
            onclick={() => addFigure(digest)}
            data-region="tool-figure-add"
          >
            Add to board
          </button>
        </div>
      </figure>
    {/each}
    {#if part.result && !part.result.ok}
      <p class="text-destructive px-2 py-1 text-xs">The code did not run cleanly.</p>
    {/if}
    {#if added}
      <p class="text-muted-foreground px-2 pb-1 text-xs">Added to {added.split("/").at(-1)}</p>
    {/if}
    <details class="border-t px-2 py-1 text-xs">
      <summary class="text-muted-foreground cursor-pointer select-none">Show code</summary>
      <pre class="bg-muted mt-1 overflow-x-auto rounded p-2 text-[11px] leading-snug"><code>{part.input.code}</code></pre>
      {#if part.result?.text}
        <pre class="mt-1 overflow-x-auto p-1 text-[11px] whitespace-pre-wrap">{part.result.text.replace(/Figures \(shown[\s\S]*$/, "")}</pre>
      {/if}
    </details>
  </div>
{:else}
  <p class="text-muted-foreground my-1 flex items-center gap-1.5 text-xs" data-region="tool-board">
    <span aria-hidden="true">✎</span>
    {#if !part.result}
      {doing[part.name] ?? `Using ${part.name}…`}
    {:else if part.result.ok}
      {said[part.name] ?? part.name}{#if part.name === "edit_document" && part.input?.why}: {part.input.why}{/if}
    {:else}
      <span class="text-destructive">{said[part.name] ?? part.name}: {part.result.text}</span>
    {/if}
  </p>
{/if}
