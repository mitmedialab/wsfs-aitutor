<script lang="ts">
  import "../app.css";
  import { NAME } from "$lib/name";
</script>

<!--
  @component
  The site root, at `/`: where to go from here, and nothing else.

  `data-sveltekit-reload`: each link is a full page load. The workspace must
  start with its own `app.html` start-up screen, and the sign-in page without
  this page's stylesheet in the document.
-->
<main
  class="flex h-dvh flex-col items-center justify-center gap-6 p-8 text-center"
  data-sveltekit-reload
>
  <h1 class="text-2xl font-semibold">{NAME}</h1>
  <nav class="flex gap-3">
    <a
      class="bg-primary text-primary-foreground rounded-md px-4 py-2 text-sm font-medium"
      href="/app/">Open the workspace</a
    >
    <a class="rounded-md border px-4 py-2 text-sm font-medium" href="/login/"
      >Sign in</a
    >
  </nav>
</main>
