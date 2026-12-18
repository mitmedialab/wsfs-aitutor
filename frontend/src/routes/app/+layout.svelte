<!--
  @component
  Around every `/app/` page: the workspace's stylesheet, its `Layout` (the
  light/dark mode and the toaster), and a banner offering a refresh once a
  newer build is being served (SvelteKit's `updated`, polled every minute;
  see `vite.config.ts`).
-->
<script lang="ts">
  import "../../app.css";
  import { updated } from "$app/state";
  import Layout from "$lib/workspace/Layout.svelte";

  let { children } = $props();
</script>

<Layout />
{#if updated.current}
  <!-- A newer build is being served than the one this page loaded. Nothing
       here breaks, but the student is on the old design until they reload. -->
  <div
    class="bg-primary text-primary-foreground fixed inset-x-0 bottom-0 z-[1001] flex items-center justify-center gap-3 px-4 py-2 text-sm shadow-lg"
    role="status"
    data-region="new-version"
  >
    <span>A new version of the workspace is available.</span>
    <button
      type="button"
      class="bg-primary-foreground text-primary rounded-md px-2.5 py-1 text-xs font-medium"
      onclick={() => location.reload()}
    >
      Refresh now
    </button>
  </div>
{/if}
{@render children()}
