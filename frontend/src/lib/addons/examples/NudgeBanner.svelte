<!--
  @component
  The idle nudge's banner: nothing at all until the person has been idle,
  then one line and a button that asks the tutor. See `nudge.svelte.ts`.
-->
<script lang="ts">
  import type { Nudge } from "./nudge.svelte";
  import type Self from "./NudgeBanner.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./NudgeBanner.harness";

  let { nudge }: { nudge: Nudge } = $props();
</script>

{#if nudge.idle}
  <div
    class="flex items-center gap-3 border-b border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm"
    data-region="nudge"
  >
    <span>Been quiet for a while? The tutor can suggest a next step.</span>
    <button
      type="button"
      class="rounded border border-sky-500/40 px-2 py-0.5 hover:bg-sky-500/15"
      data-region="nudge-ask"
      onclick={() => void nudge.ask()}
    >
      Ask for a hint
    </button>
  </div>
{/if}

<!--
  TESTS. The banner says nothing until the person has been idle; then its
  button puts the question to the tutor, with the file on screen named, and
  the banner goes away.
-->
{#snippet asksWhenClicked(
  NudgeBanner: typeof Self,
  pocket: { shell: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fake = h.fakeWorkspace(h.FILE_ON_SCREEN)}
  {@const nudge = h.nudgeOn(fake.handle)}
  <div bind:this={pocket.shell}>
    <NudgeBanner {nudge} />
  </div>
  {test(async ({ expect, flushSync }) => {
    expect(h.askButtonIn(pocket.shell)).toBe(null);

    nudge.idle = true;
    flushSync();
    h.askButtonIn(pocket.shell)?.click();
    flushSync();

    expect(fake.prompts).toEqual([
      {
        prompt: nudge.question,
        context:
          "The student had done nothing in the workspace for 120 seconds, " +
          "then asked for a hint from a banner, with week-2/loops.py on screen.",
      },
    ]);
    expect(h.askButtonIn(pocket.shell)).toBe(null);
  })}
{/snippet}

<!--
  The same banner as the workspace draws it: the add-on's `banner`, a
  snippet made from this component by `createComponentSnippet`.
-->
{#snippet itIsDrawnAsTheAddOnsBanner(
  NudgeBanner: typeof Self,
  pocket: { shell: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const fake = h.fakeWorkspace(h.FILE_ON_SCREEN)}
  {@const nudge = h.nudgeOn(fake.handle)}
  <div bind:this={pocket.shell}>
    {@render nudge.banner()}
  </div>
  {test(async ({ expect, flushSync }) => {
    expect(NudgeBanner).toBeDefined();
    expect(h.askButtonIn(pocket.shell)).toBe(null);
    nudge.idle = true;
    flushSync();
    expect(h.askButtonIn(pocket.shell)?.textContent?.trim()).toBe("Ask for a hint");
  })}
{/snippet}
