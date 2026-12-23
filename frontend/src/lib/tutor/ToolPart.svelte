<!--
  @component
  One tool the tutor used, as it appears in the conversation.

  - `show_graph`: a live Desmos graph, with "Add to board".
  - `run_python`, `run_file`: the figures it drew, with "Add to board", and
    the code (or, for one of its own files, what it printed) folded away
    underneath.
  - `propose_edit`, `create_file`: a card with the change, and Apply (or
    Create) and Dismiss. See `ProposedChange.svelte`.
  - `edit_document` and the board's changes: a card listing what would
    change, and Apply and Dismiss. See `ProposedAction.svelte`.
  - `show_lines`: which lines it pointed at; clicking shows them again.
  - any other tool -- the board's, the document's, the workspace's reads,
    its writes in its own folders: a short line saying what it did. A read
    or a look opens to show exactly what the tutor was given back: the text
    and the pictures, as its tool answered (`Turn.parts`).

  "Add to board" shows only while a board is open, and adds to the one last
  worked on.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { boards } from "../editors/whiteboard/registry.svelte";
  import { loadDesmos } from "../editors/whiteboard/desmos";
  import type { Workspace } from "../wsfs/";
  import type { Choice, Part } from "./conversation.svelte";
  import { code } from "./code.svelte";
  import ProposedAction from "./ProposedAction.svelte";
  import ProposedChange from "./ProposedChange.svelte";
  import { CHANGE_TOOLS, type ToolAnswer } from "./tools";
  import type Self from "./ToolPart.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./ToolPart.harness";

  type Props = {
    /** The tool call, and its result once the tutor has it. */
    part: Extract<Part, { type: "tool" }>;
    /** Where a `run_python` call's figures are stored. Without it they are not shown. */
    workspace?: Workspace;
    /** Told what the person did with a change offered as a card, to keep it with the transcript. */
    recordChoice?: (choice: Choice) => void;
    /** The whole of a read kept by reference (`ToolAnswer.by_reference`), made again. Without it, its first line is all. */
    remake?: () => Promise<ToolAnswer>;
  };
  let { part, workspace, recordChoice, remake }: Props = $props();

  /** A read kept by reference, made again once it is opened. */
  let remade = $state<ToolAnswer | "reading">();
  const opened = (event: Event) => {
    if (!(event.currentTarget as HTMLDetailsElement).open || remade || !part.result?.by_reference || !remake) return;
    remade = "reading";
    void remake().then((answer) => (remade = answer));
  };

  const PALETTE = ["#c74440", "#2d70b3", "#388c46", "#6042a6", "#fa7e19", "#000000"];

  let boardPath = $state<string>();
  const canAdd = $derived(boards.current !== undefined);

  // -- show_graph --------------------------------------------------------------

  let host = $state<HTMLDivElement>();
  let calculator: any;
  let graphError = $state<string>();

  /**
   * MADE ONCE THE CARD HAS A WIDTH, and told whenever it changes. A Desmos
   * calculator measures its box when it is made: made while the answer was
   * still an empty, zero-width bubble, it drew at no width and then -- when
   * the bubble filled out -- kept that scale and showed a zoomed-in sliver.
   */
  onMount(() => {
    if (part.name !== "show_graph" || !host) return;
    let hasMadeCalculator = false;
    const observer = new ResizeObserver(() => {
      if (!host || host.clientWidth < 40) return;
      if (hasMadeCalculator) return calculator?.resize();
      hasMadeCalculator = true;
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
        .catch((reason) => (graphError = String(reason)));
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
    boardPath = board.path;
  };

  // -- run_python ---------------------------------------------------------------

  const figures = $derived(
    ((part.result?.data as { figures?: string[] } | null | undefined)?.figures ?? []) as string[],
  );
  /** The pictures a read or a look gave the tutor: a board, a document, an image file. */
  const pictures = $derived(part.name === "run_python" || part.name === "run_file" ? [] : (part.result?.images ?? []));
  let urls = $state<Record<string, string>>({});
  $effect(() => {
    for (const digest of [...figures, ...pictures]) {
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
    boardPath = board.path;
  };

  // -- the board ------------------------------------------------------------------

  const toolLabels: Record<string, string> = {
    view_board: "Looked at the board",
    view_document: "Looked at your document",
  };
  const progressLabels: Record<string, string> = {
    view_board: "Looking at the board…",
    read_board: "Reading your board…",
    read_document: "Reading your document…",
    run_python: "Running Python…",
    view_document: "Looking at your document…",
    list_files: "Looking at your files…",
    read_file: "Reading a file…",
    search_files: "Searching your files…",
    file_history: "Looking at a file's history…",
    read_run_output: "Reading what your program printed…",
    write_file: "Writing a file…",
    edit_file: "Changing a file…",
    delete_file: "Deleting a file…",
    run_file: "Running one of its files…",
  };

  /** What a write in one of the other folders did, in a few words. */
  const describeWrite = (name: string, input: Record<string, any>): string | undefined => {
    const path = input.path ?? "a file";
    switch (name) {
      case "write_file":
        return `Wrote ${path}`;
      case "edit_file":
        return `Changed ${path}`;
      case "delete_file":
        return `Deleted ${path}`;
    }
  };

  /** What a workspace read did, in a few words, from what it was asked. */
  const describeRead = (name: string, input: Record<string, any>): string | undefined => {
    switch (name) {
      case "list_files":
        return input.path ? `Looked in ${input.path}` : "Looked at your files";
      case "read_file":
        return (
          `Read ${input.path ?? "a file"}` +
          (input.version ? ` as it was at version ${input.version}` : "") +
          (input.start_line ? `, from line ${input.start_line}` : "")
        );
      case "file_history":
        return `Looked at the history of ${input.path ?? "a file"}`;
      case "search_files":
        return `Searched your files for “${input.pattern ?? ""}”`;
      case "read_run_output":
        return input.path ? `Read what ${input.path} printed` : "Read what your program printed";
      case "read_board":
        return input.picture ? "Read your board, and looked at it as you had it" : "Read your board as you had it";
      case "read_document":
        return input.picture ? "Read your document, and looked at it as you had it" : "Read your document as you had it";
    }
  };

  // -- show_lines -----------------------------------------------------------------

  const lines = $derived(
    (part.result?.data ?? {}) as { path?: string; start?: number; end?: number },
  );
  const showAgain = () => {
    const { path, start, end } = lines;
    if (path && start && end) void code.current?.show(path, start, end);
  };
</script>

{#if part.name === "show_graph"}
  <figure class="my-2 w-full shrink-0 overflow-hidden rounded-md border" data-region="tool-graph">
    {#if part.input.title}
      <figcaption class="text-muted-foreground border-b px-2 py-1 text-xs">
        {part.input.title}
      </figcaption>
    {/if}
    {#if graphError}
      <p class="text-destructive p-2 text-xs">{graphError}</p>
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
      {#if boardPath}
        <span class="text-muted-foreground text-xs">Added to {boardPath.split("/").at(-1)}</span>
      {/if}
    </div>
  </figure>
{:else if part.name === "run_python" || part.name === "run_file"}
  <div class="my-2 w-full shrink-0 rounded-md border" data-region="tool-python" data-tool={part.name}>
    {#if !part.result}
      <p class="text-muted-foreground p-2 text-xs">{progressLabels[part.name]}</p>
    {:else if part.name === "run_file"}
      <p class="text-muted-foreground border-b px-2 py-1 text-xs">Ran {part.input?.path ?? "a file"}</p>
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
    {#if boardPath}
      <p class="text-muted-foreground px-2 pb-1 text-xs">Added to {boardPath.split("/").at(-1)}</p>
    {/if}
    <details class="border-t px-2 py-1 text-xs">
      <summary class="text-muted-foreground cursor-pointer select-none">
        {part.name === "run_file" ? "Show what it printed" : "Show code"}
      </summary>
      {#if part.name === "run_python"}
        <pre class="bg-muted mt-1 overflow-x-auto rounded p-2 text-[11px] leading-snug"><code>{part.input.code}</code></pre>
      {/if}
      {#if part.result?.text}
        <pre class="mt-1 overflow-x-auto p-1 text-[11px] whitespace-pre-wrap">{part.result.text.replace(/Figures \(shown[\s\S]*$/, "")}</pre>
      {/if}
    </details>
  </div>
{:else if part.name === "propose_edit" || part.name === "create_file"}
  <ProposedChange {part} {recordChoice} />
{:else if CHANGE_TOOLS.has(part.name)}
  <ProposedAction {part} {recordChoice} />
{:else if part.name === "show_lines"}
  <p class="text-muted-foreground my-1 flex items-center gap-1.5 text-xs" data-region="tool-lines">
    <span aria-hidden="true">☞</span>
    {#if !part.result}
      Pointing at your code…
    {:else if part.result.ok}
      <button
        type="button"
        class="hover:text-foreground underline decoration-dotted"
        title="Show these lines again"
        onclick={showAgain}
      >
        {lines.path}, line{lines.start === lines.end ? "" : "s"} {lines.start}{lines.start === lines.end ? "" : `–${lines.end}`}
      </button>
    {:else}
      <span class="text-destructive">Could not point at {part.input.path}: {part.result.text}</span>
    {/if}
  </p>
{:else if part.result?.ok && !describeWrite(part.name, part.input ?? {}) && (part.result.text || pictures.length > 0)}
  <!-- A read or a look: what it did, opening to what it gave. -->
  {@const readSummary = describeRead(part.name, part.input ?? {})}
  <details
    class="text-muted-foreground group my-1 text-xs"
    data-region={readSummary ? "tool-read" : "tool-board"}
    data-tool={part.name}
    ontoggle={opened}
  >
    <summary class="hover:text-foreground flex cursor-pointer list-none items-center gap-1.5 select-none">
      <span aria-hidden="true">{readSummary ? "⌕" : "✎"}</span>
      <span>{readSummary ?? toolLabels[part.name] ?? part.name}</span>
      <span class="opacity-60 group-open:hidden" aria-hidden="true">· show what it saw</span>
    </summary>
    <div class="mt-1 flex flex-col gap-1 rounded-md border p-2" data-region="tool-read-result">
      {#each pictures as digest (digest)}
        {#if urls[digest]}
          <img src={urls[digest]} alt="what the tutor was shown" class="w-full rounded border" />
        {:else}
          <p>A picture{workspace ? "…" : " (not shown here)"}</p>
        {/if}
      {/each}
      {#if part.result.by_reference && remake}
        <!-- Kept as what it was of: the rest is made again, as it was then. -->
        {#if remade === undefined || remade === "reading"}
          <p>{part.result.text}</p>
          <p class="opacity-70">Reading it again…</p>
        {:else}
          <pre
            class="max-h-64 overflow-auto font-mono text-[11px] leading-snug whitespace-pre-wrap {remade.ok ? '' : 'text-destructive'}"
            data-region="tool-read-remade">{remade.text}</pre>
        {/if}
      {:else if part.result.text}
        <pre class="max-h-64 overflow-auto font-mono text-[11px] leading-snug whitespace-pre-wrap">{part.result.text}</pre>
      {/if}
    </div>
  </details>
{:else}
  {@const readSummary = describeRead(part.name, part.input ?? {})}
  {@const writeSummary = describeWrite(part.name, part.input ?? {})}
  <p
    class="text-muted-foreground my-1 flex items-center gap-1.5 text-xs"
    data-region={readSummary ? "tool-read" : writeSummary ? "tool-write" : "tool-board"}
    data-tool={part.name}
  >
    <span aria-hidden="true">{readSummary ? "⌕" : "✎"}</span>
    {#if !part.result}
      {progressLabels[part.name] ?? `Using ${part.name}…`}
    {:else if part.result.ok}
      {readSummary ?? writeSummary ?? toolLabels[part.name] ?? part.name}
    {:else}
      <span class="text-destructive">{readSummary ?? writeSummary ?? toolLabels[part.name] ?? part.name}: {part.result.text}</span>
    {/if}
  </p>
{/if}

<!--
  TESTS. In a conversation, a change the tutor offered is drawn as the person
  left it: read back after a reload applied or dismissed, and what they press
  is kept against the question it answered -- while the answer is still
  arriving, too. Each turn's tools are drawn as the panel draws them
  (`Assistant.svelte`, which cannot be loaded here: its markdown brings
  stylesheets).
-->
{#snippet aCardIsReadBackAsItWasLeft(
  ToolPart: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const talk = h.makeConversation()}
  <div bind:this={pocket.panel}>
    {#each talk.conversation.turns as turn (turn.id)}
      {#each turn.parts ?? [] as part, i (part.type === "tool" ? part.id : `text-${i}`)}
        {#if part.type === "tool"}
          <ToolPart {part} recordChoice={(choice) => talk.conversation.recordChoice(turn.id, part.id, choice)} />
        {/if}
      {/each}
    {/each}
  </div>
  {test(async ({ expect }) => {
    talk.attach();
    await h.sleep(50);
    expect(h.cards(pocket.panel)).toEqual(["applied", "offered"]);
    h.press(pocket.panel, 1, "proposal-dismiss");
    await h.sleep(10);
    expect(h.cards(pocket.panel)).toEqual(["applied", "dismissed"]);
    expect(talk.choices).toEqual([{ message_id: "M-1", call: "c2", choice: "dismissed" }]);
  })}
{/snippet}

{#snippet aCardAppliedWhileItsAnswerArrivesStaysApplied(
  ToolPart: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const answer = h.makeAnswer()}
  {@const talk = h.makeConversation(answer.stream)}
  <div bind:this={pocket.panel}>
    {#each talk.conversation.turns as turn (turn.id)}
      {#each turn.parts ?? [] as part, i (part.type === "tool" ? part.id : `text-${i}`)}
        {#if part.type === "tool"}
          <ToolPart {part} recordChoice={(choice) => talk.conversation.recordChoice(turn.id, part.id, choice)} />
        {/if}
      {/each}
    {/each}
  </div>
  {test(async ({ expect }) => {
    h.hands();
    talk.attach();
    await h.sleep(50);
    const pending = talk.conversation.ask("fix it", { filesOnScreen: [] });
    await h.sleep(50);
    expect(h.cards(pocket.panel)).toEqual(["applied", "offered", "offered"]);
    h.press(pocket.panel, 2, "proposal-apply");
    await h.sleep(10);
    answer.more();
    await pending;
    await h.sleep(10);
    expect(h.cards(pocket.panel)).toEqual(["applied", "offered", "applied"]);
    expect(talk.conversation.turns.at(-1)?.parts?.find((part) => part.type === "tool")).toMatchObject({
      choice: "applied",
    });
    expect(talk.choices).toEqual([{ message_id: "M-2", call: "c3", choice: "applied" }]);
  })}
{/snippet}

<!--
  A read the tutor made for itself opens to exactly what it was given back:
  a file's text, and a board's picture beside what it holds.
-->
{#snippet aReadOpensToWhatItGave(
  ToolPart: typeof Self,
  pocket: { el: HTMLElement },
  test: Test,
)}
  {@const workspace = { assets: { get: async () => new Blob(["png"], { type: "image/png" }) } } as unknown as Workspace}
  <div bind:this={pocket.el}>
    <ToolPart
      part={{
        type: "tool",
        id: "r1",
        name: "read_file",
        input: { path: "main.py" },
        result: { ok: true, text: "1\tprint(1 / 0)", images: [] },
      }}
    />
    <ToolPart
      {workspace}
      part={{
        type: "tool",
        id: "r2",
        name: "read_board",
        input: { picture: true },
        result: { ok: true, text: '{"items":[]}', images: ["sha-board"] },
      }}
    />
    <ToolPart part={{ type: "tool", id: "w1", name: "write_file", input: { path: "tutor/notes.md" }, result: { ok: true, text: "Wrote it.", images: [] } }} />
  </div>
  {test(async ({ expect }) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reads = [...pocket.el.querySelectorAll<HTMLDetailsElement>('details[data-region="tool-read"]')];
    expect(reads.map((one) => one.dataset.tool)).toEqual(["read_file", "read_board"]);
    expect(reads[0].querySelector("summary")?.textContent).toContain("Read main.py");
    expect(reads[0].querySelector('[data-region="tool-read-result"] pre')?.textContent).toBe("1\tprint(1 / 0)");
    expect(reads[1].querySelector('[data-region="tool-read-result"] img')?.getAttribute("src")).toMatch(/^blob:/);
    // A write is a line, and opens to nothing.
    expect(pocket.el.querySelector('[data-region="tool-write"]')?.tagName).toBe("P");
  })}
{/snippet}

<!--
  Read back with the transcript, a read kept by reference says what it was
  of, and opening it makes the rest again, once.
-->
{#snippet aReadKeptByReferenceIsMadeAgainWhenOpened(
  ToolPart: typeof Self,
  pocket: { el: HTMLElement },
  test: Test,
)}
  {@const asked = [] as string[]}
  <div bind:this={pocket.el}>
    <ToolPart
      part={{
        type: "tool",
        id: "r1",
        name: "read_file",
        input: { path: "main.py" },
        result: { ok: true, text: "main.py, lines 1-60 of 60, as it was when the student asked:", images: [], by_reference: true },
      }}
      remake={async () => {
        asked.push("r1");
        return { ok: true, text: "main.py, lines 1-60 of 60, as it was when the student asked:\n1\tprint(1 / 0)", images: [] };
      }}
    />
  </div>
  {test(async ({ expect }) => {
    const read = pocket.el.querySelector<HTMLDetailsElement>('details[data-region="tool-read"]');
    expect(read).not.toBe(null);
    expect(asked).toEqual([]);
    read!.open = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(read!.querySelector('[data-region="tool-read-remade"]')?.textContent).toContain("print(1 / 0)");
    read!.open = false;
    read!.open = true;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked).toEqual(["r1"]);
  })}
{/snippet}
