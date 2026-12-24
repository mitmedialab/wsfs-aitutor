<!--
  @component
  Takes back the tutor's last change to a document, and nothing of anybody
  else's. There only while there is one to take back.
-->
<script lang="ts" generics="T">
  import Undo from "@lucide/svelte/icons/undo-2";
  import { Button } from "../components/ui/button";
  import type { OpenDocument } from "./open-document.svelte";

  let { view }: { view: OpenDocument<T> } = $props();
</script>

{#if view.canUndoTutor && !view.readonly}
  <Button size="xs" variant="outline" onclick={() => view.doc.undoTutor()} data-region="undo-tutor" title="Take back the tutor's last change, and only that">
    <Undo class="size-3" /> Undo the tutor's change
  </Button>
{/if}
