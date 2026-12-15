<!--
  @component
  What goes with the next message.

  Named rather than counted, and shown against the input rather than in the
  transcript, because the question it answers is asked before sending: is
  the thing I am about to ask about actually in front of me?
-->
<script lang="ts">
  import PaperclipIcon from "@lucide/svelte/icons/paperclip";
  import { Badge } from "../components/ui/badge";
  import * as Tooltip from "../components/ui/tooltip";
  import { nameOf } from "../workspace/paths";

  let {
    attached,
  }: {
    /** Each file that goes with the next message, and how many of its runs go too. */
    attached: { path: string; executions: number }[];
  } = $props();
</script>

<div
  class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 text-xs"
  data-region="attached-files"
>
  <PaperclipIcon class="size-3.5 shrink-0" />
  {#each attached as { path, executions } (path)}
    <Tooltip.Provider delayDuration={200}>
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Badge
              {...props}
              variant="secondary"
              class="max-w-40 font-mono"
              data-path={path}
            >
              <span class="truncate">{nameOf(path)}</span>
              <!-- What goes with the file, not just the file. A question
                   asked about a script that has been run three times carries
                   three runs' output, and the person asking should be able to
                   see that before they send it. -->
              {#if executions > 0}
                <span class="opacity-70" data-region="attached-runs">
                  · {executions}
                  {executions === 1 ? "run" : "runs"}
                </span>
              {/if}
            </Badge>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="top" class="font-mono">{path}</Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  {:else}
    <span data-region="attached-none">no files in view</span>
  {/each}
</div>
