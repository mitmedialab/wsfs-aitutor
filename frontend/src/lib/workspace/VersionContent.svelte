<!--
  @component
  What a file said at one moment, drawn as the file itself is: in its own
  editor when its kind has one, or as what stands for its text (a Markdown
  file's preview; both in `documents/views.ts`), as colored text when
  not or when `asText`, as a picture or a download when it is not text.

  READ-ONLY AND NOBODY ELSE'S: the text goes in a document of its own, never
  the file's room, so looking at a version changes nothing, and nobody sees
  it being looked at. The tutor is not told of it either (`preview`).

  ```svelte
  <VersionContent {workspace} entry={id} path="deck.cards" payload={version} />
  ```
-->
<script lang="ts">
  import * as Y from "yjs";
  import { onDestroy } from "svelte";
  import { besideFor, viewFor } from "../documents/views";
  import type { Payload, Workspace } from "../wsfs";
  import type { Id } from "../wsfs/contract";
  import Preview from "./Preview.svelte";

  type Props = {
    /** The open workspace: where a board's pictures and a notebook's outputs are. */
    workspace: Workspace;
    /** The file, by id. */
    entry: Id;
    /** Its path now, which says what draws it. */
    path: string;
    /** What it said. May change, and the same view follows it. */
    payload: Payload;
    /** The text itself, where the file would be drawn. */
    asText?: boolean;
  };

  let { workspace, entry, path, payload, asText = false }: Props = $props();

  const loadBoard = () => import("../editors/whiteboard/BoardView.svelte").then((m) => m.default);
  const loadNotebook = () => import("../editors/notebook/NotebookView.svelte").then((m) => m.default);
  const loadText = () => import("../editors/code/TextView.svelte").then((m) => m.default);

  const view = $derived(asText ? undefined : viewFor(path));
  const beside = $derived(asText ? undefined : besideFor(path));
  const said = $derived(payload.kind === "text" ? payload.text : undefined);

  const doc = new Y.Doc();
  const text = doc.getText("content");
  onDestroy(() => doc.destroy());
  // Before anything below is drawn, so no editor opens on an empty file.
  $effect.pre(() => {
    const now = said ?? "";
    if (text.toString() === now) return;
    doc.transact(() => {
      text.delete(0, text.length);
      text.insert(0, now);
    });
  });
</script>

{#snippet plain()}
  <!-- Until the editor's coloring has loaded, or if it cannot be. -->
  <pre class="h-full overflow-auto p-3 font-mono text-[0.8rem] leading-relaxed whitespace-pre-wrap">{said}</pre>
{/snippet}

<div class="flex h-full min-h-0 w-full min-w-0 flex-col" data-region="version-content">
  {#if said === undefined}
    <Preview {path} {payload} />
  {:else if view?.name === "board"}
    {#await loadBoard() then BoardView}
      <BoardView {entry} {path} {text} readonly preview assets={workspace.assets} />
    {:catch}{@render plain()}{/await}
  {:else if view?.name === "notebook"}
    {#await loadNotebook() then NotebookView}
      <NotebookView {text} readonly assets={workspace.assets} />
    {:catch}{@render plain()}{/await}
  {:else if view?.editor}
    {#await view.editor() then DocumentEditor}
      <DocumentEditor {entry} {path} {text} readonly preview />
    {:catch}{@render plain()}{/await}
  {:else if beside?.standsForText}
    {#await beside.view() then BesideText}
      <BesideText {path} {text} readonly {workspace} />
    {:catch}{@render plain()}{/await}
  {:else}
    {#await loadText()}{@render plain()}{:then TextView}
      <TextView {path} text={said} />
    {:catch}{@render plain()}{/await}
  {/if}
</div>
