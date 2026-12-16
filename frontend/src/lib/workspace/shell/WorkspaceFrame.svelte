<!--
  @component
  A page holding one workspace: `Header.svelte` on top, and `children` filling
  the rest of the height.

  ```svelte
  <WorkspaceFrame title="hello.py" event="Week 1" course="Intro to Python">
    <WorkspacePane {workspace} {entering} system="" />
  </WorkspaceFrame>
  ```
-->
<script lang="ts">
  /**
   * A workspace, and the chrome that says which one.
   *
   * The workspace fills whatever it is given, so this is what decides that
   * "whatever" is the page minus the header.
   */
  import type { Snippet } from "svelte";
  import Header from "./Header.svelte";

  let {
    title,
    event,
    course,
    destinations,
    actions,
    account,
    children,
  }: {
    /** Passed to `Header.svelte`. */
    title: string;
    /** Passed to `Header.svelte`. */
    event: string;
    /** Passed to `Header.svelte`. */
    course: string;
    /** The host's own places to go, on the header strip. See `Header.svelte`. */
    destinations?: Snippet;
    /** The host's own controls on the header strip. See `Header.svelte`. */
    actions?: Snippet;
    /** Who is signed in, at the far right of the strip. See `Header.svelte`. */
    account?: Snippet;
    /** The workspace, given everything under the header. */
    children: Snippet;
  } = $props();
</script>

<div class="bg-background text-foreground grid h-full min-h-0 grid-rows-[auto_minmax(0,1fr)]">
  <Header {title} {event} {course} {destinations} {actions} {account} />
  <main class="min-h-0">
    {@render children()}
  </main>
</div>
