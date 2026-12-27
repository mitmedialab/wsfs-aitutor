<!--
  @component
  Takes back the tutor's last change to a document, and nothing of anybody
  else's. There only while there is one to take back. Where somebody has written
  in what the tutor wrote, that change stays and can't be taken back any more, and
  a toast says so. The next press takes back the change before it.
-->
<script lang="ts" generics="T">
  import Undo from "@lucide/svelte/icons/undo-2";
  import { toast } from "svelte-sonner";
  import { Button } from "../components/ui/button";
  import type { OpenDocument } from "./open-document.svelte";

  let { view }: { view: OpenDocument<T> } = $props();

  const undo = () => {
    const outcome = view.doc.undoTutor();
    if (!outcome.ok) toast(`The tutor's change stays: ${outcome.why}.`);
  };
</script>

{#if view.canUndoTutor && !view.readonly}
  <Button size="xs" variant="outline" onclick={undo} data-region="undo-tutor" title="Take back the tutor's last change, and only that">
    <Undo class="size-3" /> Undo the tutor's change
  </Button>
{/if}
