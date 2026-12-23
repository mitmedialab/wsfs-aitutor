<!--
  @component
  The button for what was deleted from this workspace, and the list it opens:
  each with where it was, when it went, and a button that brings it back.
  Draws nothing while nothing is deleted. `FileTree.svelte` puts it with its
  other buttons.

  ```svelte
  <DeletedFiles {workspace} />
  ```
-->
<script lang="ts">
  import ArchiveRestoreIcon from "@lucide/svelte/icons/archive-restore";
  import type { Workspace } from "../wsfs";
  import { Button } from "../components/ui/button";
  import * as Dialog from "../components/ui/dialog";
  import { bringBack, listDeleted, type Deleted } from "./deleted";

  let {
    workspace,
  }: {
    /** The open workspace. */
    workspace: Pick<Workspace, "undelete" | "entries" | "index" | "watch">;
  } = $props();

  let deleted = $state.raw<Deleted[]>([]);
  let open = $state(false);
  /** What is on its way back, which can't be asked for twice. */
  let returning = $state<string>();
  /** What happened to the last one asked for. */
  let said = $state<{ text: string; failed: boolean }>();

  $effect(() => {
    const read = () => (deleted = listDeleted(workspace.entries()));
    read();
    return workspace.watch(read);
  });

  $effect(() => {
    if (!open) said = undefined;
  });

  const ask = async ({ id, path }: Deleted) => {
    returning = id;
    said = undefined;
    try {
      const now = await bringBack(workspace, id);
      said = { text: now === undefined || now === path ? `${path} is back.` : `${path} is back, as ${now}.`, failed: false };
    } catch (reason) {
      console.error(`could not bring ${path} back`, reason);
      said = { text: `${path} could not be brought back. Try again in a moment.`, failed: true };
    } finally {
      returning = undefined;
    }
  };
</script>

{#if deleted.length > 0 || open}
  <Button
    variant="ghost"
    size="sm"
    class="flex-1"
    title="See what was deleted from this workspace, and bring it back"
    onclick={() => (open = true)}
  >
    <ArchiveRestoreIcon />
    Deleted files
  </Button>
{/if}

<Dialog.Root bind:open>
  <Dialog.Content class="flex max-h-[80dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
    <Dialog.Header class="shrink-0 border-b px-5 py-4">
      <Dialog.Title class="text-base">Deleted files</Dialog.Title>
      <Dialog.Description>
        Each comes back with its text and its history. A folder brings back what was deleted with it. Nothing you have now is
        replaced.
      </Dialog.Description>
    </Dialog.Header>
    <ul class="min-h-0 flex-1 overflow-auto px-2 py-2" data-region="deleted-files">
      {#each deleted as one (one.id)}
        <li class="flex items-center gap-3 px-3 py-1.5">
          <span class="min-w-0 flex-1">
            <span class="block truncate font-mono text-sm" title={one.path}>{one.path}</span>
            {#if one.at}
              <span class="text-muted-foreground block text-xs">Deleted {one.at.toLocaleString()}</span>
            {/if}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={returning !== undefined}
            aria-label={`Bring back ${one.path}`}
            onclick={() => ask(one)}
          >
            {returning === one.id ? "Bringing back…" : "Bring back"}
          </Button>
        </li>
      {:else}
        <li class="text-muted-foreground px-3 py-2 text-sm">Nothing is deleted.</li>
      {/each}
    </ul>
    <p
      class={["shrink-0 px-5 pb-4 text-sm empty:hidden", said?.failed && "text-destructive"]}
      role="status"
    >{said?.text}</p>
  </Dialog.Content>
</Dialog.Root>
