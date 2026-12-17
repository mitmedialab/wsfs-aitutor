<!--
  @component
  Which files the tutor is told are on screen with the next message.

  TOLD, NOT SENT. The tutor gets each file's name, its size and where the
  person is in it (the lines in view, the cursor, a selection), and reads
  what it needs with its tools, as the files were when the question was
  asked (`llms/tutor/tutor.py`, `_shown`). So this shows what the tutor will
  know the person is looking at, not a parcel of files.

  Named rather than counted, and shown against the input rather than in the
  transcript, because the question it answers is asked before sending: is
  the thing I am about to ask about actually in front of me?
-->
<script lang="ts">
  import EyeIcon from "@lucide/svelte/icons/eye";
  import { Badge } from "../components/ui/badge";
  import * as Tooltip from "../components/ui/tooltip";
  import { nameOf } from "../workspace/paths";

  let {
    attached,
  }: {
    /** Each file on screen as the next message goes, and how many of its runs the terminal shows. */
    attached: { path: string; executions: number }[];
  } = $props();
</script>

<div
  class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 text-xs"
  data-region="attached-files"
>
  <EyeIcon class="size-3.5 shrink-0" aria-label="On screen for the tutor" />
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
              <!-- The runs the terminal shows go too: the tutor is told how
                   the latest ended, and can read what they printed. -->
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
