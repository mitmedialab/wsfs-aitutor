<!--
  @component
  How hard the tutor should think about the next question.

  A SLIDER RATHER THAN A MENU, because what is being chosen is one
  continuous thing -- how long you are willing to wait -- and a row of words
  makes four unrelated options out of a single dial. Dragging right is
  visibly "more", which is the whole idea, and it costs one gesture where a
  menu costs a click, a read and a second click.

  THE TRADE IS NAMED AT BOTH ENDS, not implied by the direction. Somebody
  who has never thought about this has no reason to expect that the
  right-hand end costs them time, and a control whose price is invisible
  gets dragged to the top once and left there. `Faster response` against
  `More thorough answer` says which way is which and what each buys -- where
  a bare "better" only says one end is worse, without saying at what.

  THREE STACKED ROWS so the track can have the full width. Squeezing a label
  and two end captions onto one line with the slider leaves the slider
  itself a stub, and a stub with four positions is hard to land on
  deliberately -- which is the one thing this control has to be good at.

  DRAWN ONLY WHEN THERE IS A CHOICE. Which levels exist is the model's
  business, settled on the server and handed down -- see
  `thinking.svelte.ts` -- so a model offering one level, or a caller that
  named none at all, gets no control rather than a dead one.
-->
<script lang="ts">
  import { THINKING_LEVEL_LABELS } from "../wsfs/contract";
  import type { ThinkingLevels } from "./thinking.svelte";

  let {
    thinking,
  }: {
    /** What this model offers and what is chosen; the slider sets `thinking.at`. */
    thinking: ThinkingLevels;
  } = $props();

  const description = $derived(
    thinking.level === undefined ? undefined : THINKING_LEVEL_LABELS[thinking.level],
  );
  const title = $derived(
    description === undefined
      ? "How hard the tutor thinks before answering"
      : `Thinking level: ${description.label} — ${description.hint.toLowerCase()}.` +
        " More thinking means slower replies, often better ones.",
  );
</script>

{#if thinking.choosable}
  <div
    class="flex w-full min-w-0 flex-col gap-0.5"
    data-region="thinking"
    data-level={thinking.level}
  >
    <div class="flex min-w-0 items-baseline gap-1.5">
      <span
        class="text-muted-foreground shrink-0 text-(length:--text-2xs)"
        id="thinking-label"
      >
        Thinking level:
      </span>
      <!--
        BESIDE THE LABEL rather than under the handle. A readout that tracks
        the handle moves while it is being dragged, which is the moment it is
        most worth reading; here it is always in the same place, and the label
        it belongs to is the thing immediately before it.
      -->
      <span
        class="text-foreground min-w-0 truncate font-medium text-(length:--text-2xs)"
        data-region="thinking-level"
      >
        {description?.label ?? ""}
      </span>
    </div>

    <input
      type="range"
      class="accent-primary h-4 w-full cursor-pointer bg-transparent"
      data-region="thinking-slider"
      min="0"
      max={thinking.levels.length - 1}
      step="1"
      value={thinking.at}
      {title}
      aria-labelledby="thinking-label"
      aria-valuetext={description?.label ?? ""}
      oninput={(event) => (thinking.at = Number(event.currentTarget.value))}
    />

    <!--
      Under the track and hard against its ends, so each caption sits over the
      end of the range it describes. `aria-hidden`, because a screen reader is
      told the level itself through `aria-valuetext` -- reading out two captions
      that describe positions it cannot see would be noise.
    -->
    <div
      class="text-muted-foreground flex min-w-0 justify-between gap-2 text-(length:--text-2xs)"
      aria-hidden="true"
    >
      <span class="truncate">Faster response</span>
      <span class="truncate">More thorough answer</span>
    </div>
  </div>
{/if}
