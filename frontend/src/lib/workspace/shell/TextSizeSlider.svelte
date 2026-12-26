<!--
  @component
  A slider for one panel's text size, with a button back to 100%.
-->
<script lang="ts">
  /**
   * The control that makes one panel's text bigger.
   *
   * A slider rather than a pair of buttons: somebody setting this is standing
   * at a projector with a room waiting, and "drag until it looks right from
   * the back" is one gesture where stepping to it is eight.
   *
   * The glyph is the way back. Overshooting is the ordinary failure here --
   * the size that reads from the back row is far too large to work in -- and
   * a slider with no home to return to leaves somebody hunting for 100%
   * afterwards, which is a fiddly thing to do in front of people.
   */
  import ALargeSmall from "@lucide/svelte/icons/a-large-small";
  import { LARGEST, SMALLEST, STEP, type TextSize } from "../textsize.svelte";
  import type Self from "./TextSizeSlider.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./TextSizeSlider.harness";

  let {
    size,
    label = "Text size",
  }: {
    /** The size this slider sets; it is changed in place. */
    size: TextSize;
    /** What this is the size OF, for anything that has to say it aloud. */
    label?: string;
  } = $props();

  const tooltip = $derived(`${label}: ${size.percent}%`);
</script>

<!--
  ITS OWN SCALE IS ONE, and it says so itself rather than relying on where it
  was put: a control that grew with what it controls is one somebody who has
  overshot cannot reach to put back. See `app.css`.
-->
<div
  class="flex shrink-0 items-center gap-1"
  data-region="text-size"
  data-scale={size.scale}
  data-text-scale="chrome"
>
  <button
    type="button"
    class="text-muted-foreground hover:text-foreground hover:bg-muted/60 flex size-5 shrink-0 items-center justify-center rounded"
    data-region="text-size-reset"
    title="{tooltip} — click to put it back"
    aria-label="Reset {label.toLowerCase()}"
    onclick={() => size.reset()}
  >
    <ALargeSmall class="size-3.5" />
  </button>

  <input
    type="range"
    class="accent-primary h-4 w-16 shrink cursor-pointer bg-transparent"
    data-region="text-size-slider"
    min={SMALLEST}
    max={LARGEST}
    step={STEP}
    value={size.scale}
    aria-label={label}
    aria-valuetext="{size.percent}%"
    title={tooltip}
    oninput={(event) => (size.scale = Number(event.currentTarget.value))}
  />

  <!--
    Read only once it has been moved -- a panel sitting at 100% is saying
    nothing worth reading -- but the WIDTH IS HELD EITHER WAY, and that is
    not a detail.

    This used to be an `{#if}`, and the control is pushed to the right edge
    of the strip it sits on. So the moment a drag reached exactly 100% this
    span left the row, the group narrowed by its width and the gap before it,
    and the track slid 36px right -- out from under the pointer that was
    dragging it. The browser reads the next mouse move against the track's
    new position, which on a 64px track is most of its travel: 105% became
    80% in one pixel of movement, and putting the readout back moved
    everything again. A control cannot be dragged through a size that moves
    it. Hidden rather than removed, so the row is the same width at every
    size, and `visibility` rather than opacity so a reader is not offered
    "100%" by a screen reader when nothing is shown.

    On a strip with no room for it (the strip is a `@container`) there is no
    readout at any size. The title says it.
  -->
  <span
    class="text-muted-foreground w-8 shrink-0 text-right tabular-nums text-(length:--text-2xs) @max-sm:hidden"
    class:invisible={!size.hasChanged}
    data-region="text-size-percent"
    data-changed={size.hasChanged}
  >
    {size.percent}%
  </span>
</div>

<!--
  TESTS. That the slider does not move as it passes 100%.

  WHAT WENT WRONG ONCE: the percent readout was drawn only when the size had
  been changed, and the control is pushed to the right edge of the strip -- so
  at exactly 100% the readout left the row, the group narrowed by 36px, and the
  track slid out from under the pointer dragging it. A single pixel of movement
  went 105% → 80%, and putting the readout back moved everything again.

  So `trackStaysPut` measures the track rather than the value: what has to be
  true is that where it is drawn does not depend on what it is set to. Numbers
  are noted as well as asserted, because a failure here is a distance and the
  distance is the diagnosis. Measuring needs a real browser (jsdom lays nothing
  out, so every box is at 0 and "did not move" would pass for nothing): under
  Vitest it is skipped, and `npm run report` runs it in Chromium.
-->
{#snippet trackStaysPut(
  TextSizeSlider: typeof Self,
  pocket: { strip: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const size = h.createForgetfulSize()}
  <!-- `PanelHeading`, as the explorer draws it: a name, then the controls
       pushed to the right edge by `ml-auto`. -->
  <div
    bind:this={pocket.strip}
    class="flex h-9 shrink-0 items-center gap-2 border-b px-3"
    style="width: 260px"
    data-text-scale="chrome"
  >
    <h2 class="text-muted-foreground min-w-0 truncate text-[0.68rem]">
      EXPLORER
    </h2>
    <div class="ml-auto flex shrink-0 items-center">
      <TextSizeSlider {size} label="Explorer text size" />
    </div>
  </div>
  {test(async ({ expect, note, capture, context }) => {
    h.needsRealLayout(context, "it measures where the track is drawn");
    const at = async (scale: number) => {
      size.scale = scale;
      await h.frames(2);
      const box = { ...h.boxOf(pocket.strip), read: h.isReadoutShown(pocket.strip) };
      note(
        `${size.percent}%: track left ${box.left}, width ${box.width}` +
          `, readout ${box.read ? "shown" : "hidden"}`,
      );
      return box;
    };

    const above = await at(1.05);
    const home = await at(1);
    const below = await at(0.95);
    await capture(pocket.strip, "on either side of 100%");

    note(`105% → 100% moved the track ${home.left - above.left}px`);
    note(`100% → 95% moved it back ${below.left - home.left}px`);

    // The regression: the readout used to leave the row at exactly 100%,
    // which moved the track out from under whoever was dragging it. It is
    // still not READ there -- only its width stays.
    expect([above.read, home.read, below.read]).toEqual([true, false, true]);
    expect(above.width).toBeGreaterThan(0);
    expect(home.left).toBe(above.left);
    expect(below.left).toBe(above.left);
  })}
{/snippet}

<!--
  The half of the same regression that is not a measurement, so it runs under
  Vitest too: at 100% the readout is HIDDEN, not removed -- the span stays in
  the row, holding its width, and only stops being read.
-->
{#snippet readoutKeptAtHome(
  TextSizeSlider: typeof Self,
  pocket: { strip: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const size = h.createForgetfulSize()}
  <div bind:this={pocket.strip}>
    <TextSizeSlider {size} label="Explorer text size" />
  </div>
  {test(async ({ expect, flushSync }) => {
    const readout = () =>
      pocket.strip.querySelector<HTMLElement>(
        '[data-region="text-size-percent"]',
      );
    size.scale = 1.05;
    flushSync();
    expect(h.isReadoutShown(pocket.strip)).toBe(true);
    expect(readout()?.textContent?.trim()).toBe("105%");

    size.scale = 1;
    flushSync();
    expect(readout()).not.toBe(null);
    expect(h.isReadoutShown(pocket.strip)).toBe(false);
    expect(readout()?.classList.contains("invisible")).toBe(true);
  })}
{/snippet}
