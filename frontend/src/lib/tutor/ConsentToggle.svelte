<!--
  @component
  The student's switch for letting the tutor change their files without
  asking. Off (the default), each change the tutor makes to their code, a
  document or the board is a card to apply or dismiss; on, the change is made
  as the tutor makes it, still one step to undo. See `consent.svelte.ts`.

  DRAWN ONLY WHERE THERE IS A CHOICE: an activity whose tutor settings say
  every change is a card, or that the tutor changes nothing, has no switch
  (`consent.offered`).

  IN THE PANEL'S HEADING, not the composer's toolbar: the toolbar draws a
  rule only when there is a choice of thinking levels, and a switch every
  workspace has would draw it everywhere.
-->
<script lang="ts">
  import PencilLine from "@lucide/svelte/icons/pencil-line";
  import { consent } from "./consent.svelte";

  const title = $derived(
    consent.changesWithoutAsking
      ? "The tutor changes your files without asking (each change can be undone). Click to have it ask first."
      : "The tutor asks before changing your files. Click to let it change them without asking.",
  );
  /** Also the start of its name, so that saying what is on the button finds it. */
  const shown = $derived(consent.changesWithoutAsking ? "Edits on" : "Asks first");
</script>

{#if consent.offered}
<button
  type="button"
  class="flex h-5 shrink-0 items-center gap-1 rounded px-1 text-(length:--text-2xs) {consent.changesWithoutAsking
    ? 'bg-primary/15 text-foreground'
    : 'text-muted-foreground hover:text-foreground hover:bg-muted/60'}"
  aria-pressed={consent.changesWithoutAsking}
  aria-label="{shown}: let the tutor change my files without asking"
  {title}
  data-region="changes-without-asking"
  onclick={() => (consent.changesWithoutAsking = !consent.changesWithoutAsking)}
>
  <PencilLine class="size-3.5" />
  {shown}
</button>
{/if}
