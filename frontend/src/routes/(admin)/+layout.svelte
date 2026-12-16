<script lang="ts">
  import "./admin.css";

  let { children } = $props();
</script>

<svelte:head>
  <link rel="icon" href="/favicon.png" />
</svelte:head>

<!--
  `data-sveltekit-reload`: a link from here into the workspace (or anywhere
  else in this app) is a full page load, not a client-side navigation -- the
  workspace must start without this stylesheet in the document, and with its
  own `app.html` start-up screen.
-->
<div class="contents" data-sveltekit-reload>
  {@render children()}
</div>
