<script lang="ts">
  import type { AddHistory } from ".";
  import History from "./History.svelte";
  import PanelViewer from "./PanelViewer.svelte";
  import type { PageProps } from "./$types";

  let { data }: PageProps = $props();

  let addHistory: AddHistory | undefined = undefined;
</script>

<!--
  @component
  The admin page, at `/admin/` (or `/admin/?panel=<Name>` to open one panel).
  The panel on the left, what it answered on the right. `+page.ts` decides
  who gets in, and `offered.ts` which panels they see.

  PLAIN SVELTE, where the collaborative app drew these two as tabs of a
  flexlayout-react layout bridged in through svelte-preprocess-react. Two
  fixed panes were all the page ever configured, and the bridge would have
  brought React's preprocessor into every component of this app to draw them.
-->
<div class="admin-split">
  <section>
    <h2>Panel Viewer</h2>
    <div class="pane">
      <PanelViewer
        platformAdmin={data.platformAdmin}
        addHistory={(title, content) => {
          addHistory?.(title, content);
        }}
      />
    </div>
  </section>
  <section>
    <h2>History</h2>
    <div class="pane">
      <History setAddHistory={(_addHistory) => (addHistory = _addHistory)} />
    </div>
  </section>
</div>

<style>
  .admin-split {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: 0.5rem;
    height: 100%;
    padding: 0.5rem;
    background: #d0d5dd;
    font-family: "Inter", sans-serif;
  }

  section {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    border-radius: 10px;
    background: white;
    box-shadow: 0 4px 4px 0 rgba(0, 0, 0, 1);
  }

  h2 {
    margin: 0;
    padding: 0.4rem 1rem;
    background: #53389e;
    color: white;
    font-weight: 500;
  }

  .pane {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
</style>
