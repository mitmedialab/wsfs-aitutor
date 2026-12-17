<!--
  @component
  What the admin panels have answered, newest at the bottom, each as a heading
  and a JSON tree.

  Kept in `localStorage` under `admin-history`, so it outlasts a reload until
  "Clear History" is pressed.
-->
<script lang="ts">
  import JSONTree from "@sveltejs/svelte-json-tree";
  import type { AddHistory } from ".";

  type Props = {
    /**
     * Handed this pane's {@link AddHistory} once, as it mounts. The page
     * passes it on to `PanelViewer`, which gives it to each panel.
     */
    setAddHistory: (addHistory: AddHistory) => void;
  };

  let { setAddHistory }: Props = $props();

  let element = $state<HTMLElement>();

  const storageKey = "admin-history";

  const storedValue = localStorage.getItem(storageKey);

  function scrollToBottom() {
    element!.scrollTop = element!.scrollHeight;
  }

  let history: { title: string; content: any }[] = $state(
    storedValue ? JSON.parse(storedValue) : []
  );

  const addHistory: AddHistory = (title: string, content: any) => {
    history.push({ title, content });
    history = history;
    scrollToBottom();
  };

  setAddHistory(addHistory);

  $effect(() => {
    localStorage.setItem(storageKey, JSON.stringify(history));
  });
</script>

<div class="flex flex-col h-full" id="jsontree">
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="flex-grow overflow-y-scroll p-4" bind:this={element}>
    {#each history as { title, content }}
      <h2>{title}</h2>
      <JSONTree value={content} />
    {/each}
  </div>
  <div>
    <button
      class="btn btn-primary w-full"
      onclick={() => {
        localStorage.removeItem(storageKey);
        history = [];
      }}
    >
      Clear History
    </button>
  </div>
</div>

<style>
  :global(#jsontree .label) {
    display: inline-block !important;
  }
</style>
