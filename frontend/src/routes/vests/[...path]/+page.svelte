<script lang="ts">
  /**
   * Every component test snippet, each on a page of its own: `/vests` lists
   * them, `/vests/<component>/<snippet>` mounts one and runs its test live.
   * `npm run report` opens each of these in Chromium.
   *
   * sweater-vest's SvelteKit template, as it ships. DEV SERVER ONLY: the
   * list comes from the dev server (`/__sweater-vest/tests.json`), and in a
   * build this route's `+` files -- they import the library -- are renamed
   * out of SvelteKit's sight, so `npm run build` neither prerenders nor ships
   * it. `build-static-frontend.sh` checks that it did not.
   *
   * The workspace's stylesheet, so a snippet is drawn as the app draws it:
   * without it a test renders the markup and none of the design (no Tailwind
   * utilities, no shadcn tokens, no fonts), every capture in the report is of
   * something nobody will ever see, and an assertion about a computed colour
   * asks the wrong page.
   */
  import "../../../app.css";
  import Runner from "../../../../suede.sweater-vest/runtimes/Browser.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

{#if data.entry}
  {#key data.entry.key}
    <Runner entry={data.entry} />
  {/key}
{:else}
  <h1>Vests</h1>
  {#if data.key}<p>No snippet at <code>{data.key}</code>.</p>{/if}
  <ul>
    {#each data.tests as t}
      <li>
        <a href="./{t.key}">{t.name}</a>
        {#if !t.test}<em>(example)</em>{/if}
      </li>
    {/each}
  </ul>
{/if}
