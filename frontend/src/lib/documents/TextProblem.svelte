<!--
  @component
  Says that a document's text does not read, and where, over an editor that
  goes on showing the document as it last was. Pressed, it shows the place in
  the text. Nothing while the text reads.
-->
<script lang="ts" generics="T">
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import type { OpenDocument } from "./open-document.svelte";
  import type { EditorProps } from "./views";

  type Props = {
    view: OpenDocument<T>;
    /** What the file is, in a word: "deck". Also names the notice's region, `deck-problem`. */
    noun: string;
    /** What is still drawn, as a sentence's start: "The cards show", "The beat shows". */
    shows: string;
    reveal: EditorProps["reveal"];
  };
  let { view, noun, shows, reveal }: Props = $props();
  const problem = $derived(view.problems[0]);
</script>

{#if problem || view.isSomethingElse}
  <button
    type="button"
    class="notice flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
    data-region="{noun}-problem"
    title="Show it in the text"
    onclick={() => reveal?.(problem?.offset ?? 0)}
  >
    <Alert class="mt-0.5 size-3.5 shrink-0" />
    <span>
      {#if problem}
        The file's text has a problem on line {problem.line}: {problem.message}. {shows} how it last was until it is fixed.
      {:else}
        This file's text is not a {noun} right now. {shows} how it last was.
      {/if}
    </span>
  </button>
{/if}

<style>
  .notice {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
</style>
