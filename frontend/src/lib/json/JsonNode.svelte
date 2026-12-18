<!--
  @component
  One value in the structured view, and its children.

  Nothing here holds the value: it is read from the projection, and every
  change goes to `control.act`, which compiles it into a text edit or says
  why it cannot be done. A row whose syntax is being edited as text is
  shown, marked, and not editable.
-->
<script lang="ts">
  import { untrack, type Snippet } from "svelte";
  import ChevronRight from "@lucide/svelte/icons/chevron-right";
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import Plus from "@lucide/svelte/icons/plus";
  import X from "@lucide/svelte/icons/x";
  import CopyX from "@lucide/svelte/icons/copy-x";

  import Self from "./JsonNode.svelte";
  import { targetOf } from "./compile";
  import { convert, freshFor, KINDS, parseDraft, type Control, type ActiveEdit } from "./editing";
  import type { Kind, Node } from "./parse";
  import type { ShownConflict } from "./structured";

  type Props = {
    /** The value shown, from the projection: read, never changed. */
    node: Node;
    /** Show it without offering to change it. */
    readonly: boolean;
    /** Where every change goes, from the tree that holds this row. */
    control: Control;
    /** The value or key being edited as text right now, anywhere in the tree. */
    activeEdit: ActiveEdit | undefined;
    /** Conflicts worth showing, by the offset of the node they landed in. */
    conflictAt: Map<number, ShownConflict>;
    /** Draws a conflict under the row it landed in. */
    conflictCard: Snippet<[ShownConflict]>;
    /** How deep it is: 0 for the root. Rows indent by it, and deep, long lists start folded. */
    depth: number;
  };

  let { node, readonly, control, activeEdit, conflictAt, conflictCard, depth }: Props = $props();

  const container = $derived(node.kind === "object" || node.kind === "array");
  /**
   * Open to begin with near the top, or when small: the shape of a file is
   * what is worth seeing first. Decided once, so that somebody else's edit
   * does not fold up a list a person has opened.
   */
  let open = $state(untrack(() => !(depth >= 2 && node.children.length > 12)));

  const locked = $derived(readonly || !node.intact);
  const isEditingValue = $derived(activeEdit?.field === "value" && activeEdit.offset === node.offset);
  const isEditingKey = $derived(activeEdit?.field === "key" && node.key !== undefined && activeEdit.offset === node.key.offset);
  const conflict = $derived(conflictAt.get(node.offset));

  let newKey = $state<string>();

  /**
   * Enter commits and unmounts the box, and an unmounted box then reports a
   * blur -- so each commit checks the edit is still open, or the second
   * would write the same value again: a no-op on screen, but new characters
   * in the shared text and a step in everybody's history.
   */
  const commitValue = (draft: string) => {
    if (!isEditingValue) return;
    control.end();
    const value = parseDraft(node.kind, draft);
    if (value === undefined) return;
    if (value === node.value) return;
    control.act({ op: "set", target: targetOf(node), value });
  };

  const commitKey = (draft: string) => {
    if (!isEditingKey) return;
    control.end();
    if (node.key === undefined || draft === node.key.name) return;
    control.act({ op: "rename", target: targetOf(node), name: draft });
  };

  const commitAdd = () => {
    const key = newKey;
    newKey = undefined;
    if (key === undefined || key === "") return;
    control.act({ op: "add", target: targetOf(node), key, value: "" });
  };

  const keys = (event: KeyboardEvent, commit: (draft: string) => void) => {
    const input = event.currentTarget as HTMLInputElement;
    if (event.key === "Enter") {
      event.preventDefault();
      commit(input.value);
    } else if (event.key === "Escape") {
      event.preventDefault();
      control.end();
    }
  };

  const shownValue = (one: Node) => {
    if (one.kind === "string") return JSON.stringify(one.value);
    if (one.kind === "missing") return "…";
    return String(one.value);
  };

  const summary = $derived(
    node.kind === "object"
      ? `{ ${node.children.length} ${node.children.length === 1 ? "key" : "keys"} }`
      : node.kind === "array"
        ? `[ ${node.children.length} ${node.children.length === 1 ? "item" : "items"} ]`
        : "",
  );

  /** Inputs get focus when they appear: that is what clicking a value asks for. */
  const focus = (element: HTMLInputElement) => {
    element.focus();
    element.select();
  };

  const label = $derived(
    node.key !== undefined ? node.key.name : typeof node.path.at(-1) === "number" ? String(node.path.at(-1)) : undefined,
  );
</script>

<li
  class="node"
  role="treeitem"
  aria-selected="false"
  aria-expanded={container ? open : undefined}
  data-region="json-node"
  data-path={node.path.join(".")}
  data-kind={node.kind}
  data-broken={node.broken || undefined}
  data-duplicate={node.duplicate}
>
  <div class="row" class:broken={node.broken} class:shadowed={node.duplicate === "shadowed"} style:padding-left="{depth * 14 + 4}px">
    {#if container}
      <button type="button" class="toggle" onclick={() => (open = !open)} aria-label={open ? "Collapse" : "Expand"}>
        {#if open}<ChevronDown class="size-3.5" />{:else}<ChevronRight class="size-3.5" />{/if}
      </button>
    {:else}
      <span class="toggle"></span>
    {/if}

    {#if node.key !== undefined}
      {#if isEditingKey && activeEdit}
        <input
          class="edit key-edit"
          value={activeEdit.draft}
          use:focus
          oninput={(event) => control.draft(event.currentTarget.value)}
          onkeydown={(event) => keys(event, commitKey)}
          onblur={(event) => commitKey(event.currentTarget.value)}
          data-region="json-key-input"
          aria-label="Key name"
        />
      {:else}
        <button
          type="button"
          class="key"
          disabled={locked}
          title={locked ? undefined : "Click to rename"}
          onclick={() => control.begin(node, "key", node.key!.name)}
          data-region="json-key"
        >{JSON.stringify(node.key.name)}</button>
      {/if}
      <span class="punct">:</span>
    {:else if label !== undefined}
      <span class="index">{label}</span>
      <span class="punct">:</span>
    {/if}

    {#if container}
      <span class="summary">{summary}</span>
    {:else if node.kind === "boolean"}
      <label class="bool">
        <input
          type="checkbox"
          checked={node.value === true}
          disabled={locked}
          onchange={(event) => control.act({ op: "set", target: targetOf(node), value: event.currentTarget.checked })}
          data-region="json-bool"
        />
        <span class="value boolean">{String(node.value)}</span>
      </label>
    {:else if node.kind === "null" || node.kind === "missing"}
      <span class="value {node.kind}">{shownValue(node)}</span>
    {:else if isEditingValue && activeEdit}
      <input
        class="edit value-edit"
        value={activeEdit.draft}
        inputmode={node.kind === "number" ? "decimal" : undefined}
        use:focus
        oninput={(event) => control.draft(event.currentTarget.value)}
        onkeydown={(event) => keys(event, commitValue)}
        onblur={(event) => commitValue(event.currentTarget.value)}
        data-region="json-value-input"
        aria-label="Value"
      />
    {:else}
      <button
        type="button"
        class="value {node.kind}"
        disabled={locked}
        title={locked ? undefined : "Click to change"}
        onclick={() => control.begin(node, "value", String(node.value))}
        data-region="json-value"
      >{shownValue(node)}</button>
    {/if}

    {#if node.broken}
      <button type="button" class="tag broken-tag" onclick={() => control.reveal(node.offset)} title="Show it in the text">
        being edited as text
      </button>
    {/if}
    {#if node.duplicate === "shadowed"}
      <span class="tag" title="JSON keeps only the last of a repeated key">ignored: repeated below</span>
    {:else if node.duplicate === "winning"}
      <span class="tag">repeated key</span>
    {/if}

    {#if !locked}
      <span class="actions">
        {#if node.duplicate === "winning"}
          <button
            type="button"
            class="action"
            title="Remove the earlier copies of this key"
            onclick={() => control.act({ op: "dedupe", target: targetOf(node) })}
            data-region="json-dedupe"
          ><CopyX class="size-3.5" /></button>
        {/if}
        {#if node.kind === "object"}
          <button type="button" class="action" title="Add a key" onclick={() => ((newKey = ""), (open = true))} data-region="json-add"><Plus class="size-3.5" /></button>
        {:else if node.kind === "array"}
          <button
            type="button"
            class="action"
            title="Add an item"
            onclick={() => ((open = true), control.act({ op: "insert", target: targetOf(node), index: node.children.length, value: freshFor(node) }))}
            data-region="json-add"
          ><Plus class="size-3.5" /></button>
        {/if}
        <select
          class="kind"
          title="Change what kind of value this is"
          value={node.kind}
          onchange={(event) => control.act({ op: "set", target: targetOf(node), value: convert(node, event.currentTarget.value as Kind) })}
          data-region="json-kind"
        >
          {#each KINDS as kind (kind)}
            <option value={kind}>{kind}</option>
          {/each}
        </select>
        {#if depth > 0}
          <button type="button" class="action" title="Remove" onclick={() => control.act({ op: "remove", target: targetOf(node) })} data-region="json-remove"><X class="size-3.5" /></button>
        {/if}
      </span>
    {/if}
  </div>

  {#if conflict}
    <div style:padding-left="{depth * 14 + 22}px">{@render conflictCard(conflict)}</div>
  {/if}

  {#if container && open}
    <ul role="group">
      {#each node.children as child, index (`${child.key?.name ?? ""}#${index}`)}
        <Self node={child} {readonly} {control} {activeEdit} {conflictAt} {conflictCard} depth={depth + 1} />
      {/each}
      {#if newKey !== undefined}
        <li class="row" style:padding-left="{(depth + 1) * 14 + 4}px">
          <span class="toggle"></span>
          <input
            class="edit key-edit"
            placeholder="new key"
            bind:value={newKey}
            use:focus
            onkeydown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                commitAdd();
              } else if (event.key === "Escape") newKey = undefined;
            }}
            onblur={commitAdd}
            data-region="json-new-key"
            aria-label="New key"
          />
        </li>
      {/if}
    </ul>
  {/if}
</li>

<style>
  .node,
  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 1.6rem;
    padding-right: 0.5rem;
    white-space: nowrap;
  }
  .row:hover {
    background: color-mix(in oklab, var(--muted) 70%, transparent);
  }
  .row.broken {
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
  .row.shadowed {
    opacity: 0.55;
  }
  .toggle {
    display: inline-flex;
    width: 1rem;
    flex-shrink: 0;
    color: var(--muted-foreground);
  }
  .key {
    color: var(--color-sky-700, #0369a1);
  }
  :global(.dark) .key {
    color: var(--color-sky-300, #7dd3fc);
  }
  .index {
    color: var(--muted-foreground);
  }
  .punct {
    color: var(--muted-foreground);
  }
  .summary {
    color: var(--muted-foreground);
  }
  .value {
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 24rem;
    text-align: left;
  }
  .value.string {
    color: var(--color-emerald-700, #047857);
  }
  :global(.dark) .value.string {
    color: var(--color-emerald-300, #6ee7b7);
  }
  .value.number {
    color: var(--color-violet-700, #6d28d9);
  }
  :global(.dark) .value.number {
    color: var(--color-violet-300, #c4b5fd);
  }
  .value.boolean,
  .value.null,
  .value.missing {
    color: var(--color-orange-700, #c2410c);
  }
  :global(.dark) .value.boolean,
  :global(.dark) .value.null {
    color: var(--color-orange-300, #fdba74);
  }
  button.key:not(:disabled),
  button.value:not(:disabled) {
    cursor: text;
    border-radius: 3px;
  }
  button.key:not(:disabled):hover,
  button.value:not(:disabled):hover {
    outline: 1px solid var(--border);
  }
  .bool {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
  }
  .edit {
    font: inherit;
    min-width: 6rem;
    padding: 0 0.25rem;
    border: 1px solid var(--ring);
    border-radius: 3px;
    background: var(--background);
    color: var(--foreground);
  }
  .tag {
    font-family: var(--font-sans, system-ui);
    font-size: 0.6875rem;
    padding: 0 0.35rem;
    border-radius: 999px;
    background: var(--muted);
    color: var(--muted-foreground);
  }
  .broken-tag {
    color: var(--color-amber-800, #92400e);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 20%, transparent);
  }
  .actions {
    display: inline-flex;
    align-items: center;
    gap: 0.15rem;
    margin-left: auto;
    opacity: 0;
  }
  .row:hover .actions,
  .row:focus-within .actions {
    opacity: 1;
  }
  .action {
    display: inline-flex;
    padding: 0.15rem;
    border-radius: 3px;
    color: var(--muted-foreground);
  }
  .action:hover {
    background: var(--muted);
    color: var(--foreground);
  }
  .kind {
    font-family: var(--font-sans, system-ui);
    font-size: 0.6875rem;
    border: 1px solid var(--border);
    border-radius: 3px;
    background: var(--background);
    color: var(--muted-foreground);
  }
</style>
