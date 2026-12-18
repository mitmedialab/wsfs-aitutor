<script lang="ts">
  import type { AddHistory } from ".";
  import History from "./History.svelte";
  import PanelViewer from "./PanelViewer.svelte";
  import { NAME } from "$lib/name";
  import { signOut } from "$lib/account";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();

  let addHistory: AddHistory | undefined = undefined;
  let refused = $state(false);
</script>

<!--
  @component
  The admin page, at `/admin/` (or `/admin/?panel=<Name>` to open one panel;
  a retired panel's name opens the one that took its place, `panelNamed` in
  `catalog.ts`).
  A strip saying who is signed in, with the way back to the courses and out;
  under it the panels, listed by what they do, with the one chosen beside
  the list; and on the right what they answered (History). `+page.ts` decides
  who gets in, and `offered.ts` which panels they see.

  PLAIN SVELTE, where the collaborative app drew these as tabs of a
  flexlayout-react layout bridged in through svelte-preprocess-react. Fixed
  panes were all the page ever configured, and the bridge would have brought
  React's preprocessor into every component of this app to draw them.
-->
<div class="bg-base-200 flex h-full flex-col">
  <header class="border-base-300 bg-base-100 flex items-center gap-3 border-b px-4 py-2" data-region="admin-header">
    <a href="/" class="font-semibold">{NAME}</a>
    <span class="text-base-content/60 text-sm">Course admin</span>
    <nav class="ml-auto flex items-center gap-3 text-sm" aria-label="Account">
      <a class="link link-hover" href="/app/">Your courses</a>
      <span class="text-base-content/70" data-region="signed-in-as">{data.email}</span>
      <button type="button" class="btn btn-ghost btn-sm" onclick={async () => (refused = !(await signOut()))}>
        Sign out
      </button>
      {#if refused}
        <span class="text-error" role="alert">Couldn't sign out.</span>
      {/if}
    </nav>
  </header>

  <div class="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(18rem,26rem)] gap-2 p-2">
    <section class="bg-base-100 min-h-0 overflow-hidden rounded-box shadow-sm" aria-label="Panels">
      <PanelViewer
        platformAdmin={data.platformAdmin}
        addHistory={(title, content) => {
          addHistory?.(title, content);
        }}
      />
    </section>
    <section class="bg-base-100 flex min-h-0 flex-col overflow-hidden rounded-box shadow-sm" aria-labelledby="history-heading">
      <h2 id="history-heading" class="border-base-300 border-b px-4 py-2 font-medium">History</h2>
      <div class="min-h-0 flex-1">
        <History setAddHistory={(_addHistory) => (addHistory = _addHistory)} />
      </div>
    </section>
  </div>
</div>
