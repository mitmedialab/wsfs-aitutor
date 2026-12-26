<!--
  @component
  The structured view of a JSON file, beside its text.

  Everything shown is a projection of the shared `Y.Text`, recomputed when
  the text changes -- whoever changed it. Everything done here is compiled
  into an edit of that text (`compile.ts`) and refused if it would break
  it. What happens when two people edit at once is `settle.ts`'s.
-->
<script lang="ts">
  import type * as Y from "yjs";
  import { onDestroy } from "svelte";
  import Undo from "@lucide/svelte/icons/undo-2";
  import Redo from "@lucide/svelte/icons/redo-2";
  import Alert from "@lucide/svelte/icons/triangle-alert";

  import { Button } from "../components/ui/button";
  import JsonNode from "./JsonNode.svelte";
  import { StructuredEditor, type ShownConflict } from "./structured";
  import { anchor, resolve } from "./shared";
  import type { Action } from "./compile";
  import type { Node } from "./parse";
  import { dialectOf } from "./dialect";
  import type { ActiveEdit } from "./editing";
  import type Self from "./JsonTree.svelte";
  import type { Test, Widen } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./JsonTree.harness";

  type Props = {
    /** The file's text, in its room. */
    text: Y.Text;
    /** The file's path, which says how its text is read: `jsonc` for a `.tree.jsonc` file (`dialectOf`). */
    path: string;
    /** Show the tree without offering to change it. */
    readonly?: boolean;
    /** Called after every write, so the file gets stored. */
    onWrite?: () => void;
    /** Show this offset in the text editor. */
    reveal?: (offset: number) => void;
    /** Whether it is on screen. Out of sight it stays as it was, and catches up when it is looked at. */
    shown?: boolean;
  };

  let { text, path, readonly = false, onWrite, reveal, shown = true }: Props = $props();

  const editor = new StructuredEditor(text, {
    dialect: dialectOf(path) ?? "json",
    readonly,
    onWrite: () => onWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
    // Conflicts settle themselves (`settle.ts`, kept by the file's panel), unless nobody here may write.
    settles: !readonly,
  });
  let view = $state.raw(editor.state);
  $effect(() => (shown ? editor.subscribe((next) => (view = next)) : undefined));
  onDestroy(() => editor.destroy());

  /** The last thing refused, said once and then let go of. */
  let notice = $state<string>();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  const say = (message: string) => {
    notice = message;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = undefined), 4000);
  };

  const act = (action: Action) => {
    const outcome = editor.apply(action);
    if (!outcome.ok) say(outcome.why);
    return outcome.ok;
  };

  /**
   * The value being edited, held by ANCHOR rather than by offset or path:
   * somebody typing above it moves its offset, and somebody renaming its
   * parent changes its path, but an anchor stays on the same character.
   */
  let anchoredEdit = $state<{ anchor: Y.RelativePosition; field: "value" | "key"; draft: string }>();

  const activeEdit = $derived.by((): ActiveEdit | undefined => {
    void view;
    if (anchoredEdit === undefined) return undefined;
    const offset = resolve(text, anchoredEdit.anchor);
    if (offset === undefined) return undefined;
    return { offset, field: anchoredEdit.field, draft: anchoredEdit.draft };
  });

  const control = {
    act,
    begin(node: Node, field: "value" | "key", draft: string) {
      const offset = field === "key" ? node.key!.offset : node.offset;
      anchoredEdit = { anchor: anchor(text, offset), field, draft };
    },
    draft(draft: string) {
      if (anchoredEdit) anchoredEdit = { ...anchoredEdit, draft };
    },
    end() {
      anchoredEdit = undefined;
    },
    reveal: (offset: number) => reveal?.(offset),
  };

  const conflictAt = $derived(
    new Map<number, ShownConflict>(view.conflicts.flatMap((one): [number, ShownConflict][] => (one.node ? [[one.node.offset, one]] : []))),
  );

  const describe = (conflict: ShownConflict) => {
    if (conflict.kind === "together") return "Two people changed this at the same moment.";
    if (conflict.kind === "glued")
      return "This number is two people's edits joined together -- one changed it while the other removed what was beside it.";
    return "This was added inside something that somebody removed at the same moment, so it landed here instead.";
  };

  const visibleProjection = $derived(view.projection.root ? view.projection : view.lastGood);
  const stale = $derived(view.projection.root === undefined && view.lastGood !== undefined);
  const empty = $derived(view.projection.text.trim() === "");
</script>

<section class="json-tree" data-region="json-tree" aria-label="Structure of this file">
  <header class="flex shrink-0 items-center gap-1 border-b px-2 py-1 text-xs">
    <span class="text-muted-foreground font-medium">Structure</span>
    <span class="flex-1"></span>
    {#if !readonly}
      <Button
        size="icon-xs"
        variant="ghost"
        title="Undo the last change made here"
        disabled={!view.canUndo}
        onclick={() => {
          const outcome = editor.undo();
          if (!outcome.ok) say(outcome.why);
        }}
        data-region="json-undo"
      >
        <Undo />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        title="Redo"
        disabled={!view.canRedo}
        onclick={() => editor.redo()}
        data-region="json-redo"
      >
        <Redo />
      </Button>
    {/if}
  </header>

  {#if notice}
    <p class="notice border-b px-3 py-1.5 text-xs" data-region="json-notice" role="status">{notice}</p>
  {/if}

  {#if view.projection.problems.length > 0}
    {@const first = view.projection.problems[0]}
    <button
      type="button"
      class="problems flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
      data-region="json-problems"
      onclick={() => control.reveal(first.offset)}
      title="Show it in the text"
    >
      <Alert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        {#if stale}
          This file is not JSON right now. Showing how it last looked, read-only, until the text is fixed.
        {:else}
          Line {first.line}: {first.message}{view.projection.problems.length > 1
            ? ` (and ${view.projection.problems.length - 1} more)`
            : ""}. The parts marked are being edited as text, and can be changed here once it is fixed.
        {/if}
      </span>
    </button>
  {/if}

  {#each view.conflicts.filter((one: ShownConflict) => one.node === undefined) as conflict (conflict.offset)}
    {@render conflictCard(conflict)}
  {/each}

  <div class="body" data-region="json-body">
    {#if visibleProjection?.root}
      <ul class="tree" role="tree">
        <JsonNode
          node={visibleProjection.root}
          readonly={readonly || stale}
          {control}
          activeEdit={stale ? undefined : activeEdit}
          {conflictAt}
          {conflictCard}
          depth={0}
        />
      </ul>
    {:else if empty && !readonly}
      <div class="text-muted-foreground flex flex-col items-start gap-2 p-3 text-xs">
        This file is empty.
        <div class="flex gap-2">
          <Button size="xs" variant="outline" onclick={() => editor.begin("object")} data-region="json-begin-object">Start an object {"{ }"}</Button>
          <Button size="xs" variant="outline" onclick={() => editor.begin("array")} data-region="json-begin-array">Start a list [ ]</Button>
        </div>
      </div>
    {:else}
      <p class="text-muted-foreground p-3 text-xs">Nothing here can be shown as structure yet.</p>
    {/if}
  </div>
</section>

{#snippet conflictCard(conflict: ShownConflict)}
  <div class="conflict mx-2 my-1 rounded-md border px-2 py-1.5 text-xs" data-region="json-conflict" data-kind={conflict.kind}>
    <p class="mb-1">{describe(conflict)}</p>
    {#if !readonly}
      <div class="flex flex-wrap gap-1">
        {#if conflict.kind === "orphaned"}
          <Button size="xs" variant="outline" onclick={() => editor.resolve(conflict, conflict.runs[0])} data-region="json-keep">Keep it here</Button>
          <Button size="xs" variant="outline" onclick={() => editor.discard(conflict)} data-region="json-discard">Remove it</Button>
        {:else}
          {#each conflict.runs as run, index (index)}
            <Button size="xs" variant="outline" onclick={() => editor.resolve(conflict, run)} data-region="json-keep">
              Keep <code class="font-mono">{run.text.trim() || "(nothing)"}</code>
            </Button>
          {/each}
        {/if}
        <Button size="xs" variant="ghost" onclick={() => control.reveal(conflict.offset)}>Fix it in the text</Button>
      </div>
    {/if}
  </div>
{/snippet}

<!-- Out of sight it reads nothing again while the text is typed in, and says what the text says once it is looked at. -->
{#snippet restsOutOfSight(JsonTree: typeof Self, pocket: { root: HTMLElement; isHidden: Widen<false> }, h: typeof harness, test: Test)}
  {@const text = h.sharedText('{"a": "one"}')}
  <div bind:this={pocket.root}><JsonTree {text} path="plan.tree.json" shown={!pocket.isHidden} /></div>
  {test(async ({ expect }) => {
    const said = () => pocket.root.querySelector('[data-region="json-body"]')?.textContent;
    await h.drawn();
    expect(said()).toContain("one");
    pocket.isHidden = true;
    await h.drawn();
    text.insert(10, " more");
    await h.drawn();
    expect(said()).not.toContain("more");
    pocket.isHidden = false;
    await h.drawn();
    expect(said()).toContain("one more");
  })}
{/snippet}

<style>
  .json-tree {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    background: var(--background);
  }
  .body {
    flex: 1;
    overflow: auto;
    padding: 0.25rem 0 1rem;
  }
  .tree {
    list-style: none;
    margin: 0;
    padding: 0;
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 0.8125rem;
  }
  .problems {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
  :global(.dark) .problems {
    color: var(--color-amber-400, #fbbf24);
  }
  .notice {
    background: var(--muted);
  }
  .conflict {
    font-family: var(--font-sans, system-ui, sans-serif);
    white-space: normal;
    border-color: color-mix(in oklab, var(--destructive) 40%, transparent);
    background: color-mix(in oklab, var(--destructive) 8%, transparent);
  }
</style>
