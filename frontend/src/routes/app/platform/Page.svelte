<!--
  @component
  One page of writing about the platform itself, from a markdown file beside
  this one: `platform.md`, for everybody (`/app/platform/`), and `tutor.md`,
  for course staff (`/app/platform/tutor/`). Neither asks who is reading.

  ONE COPY, SHIPPED WITH THE APP, rather than a file in each activity: it is
  about the code that is running, so a deploy that changes what a program can
  do changes the page with it. The tutor is told the same facts in fewer words
  (`backend/llms/tutor/surroundings.py`); the test below holds the two
  together.
-->
<script lang="ts">
  import { MessageResponse } from "$lib/components/ai-elements/message";
  import { onMount } from "svelte";
  import type Self from "./Page.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./pages.harness";

  type Props = {
    /** The page, in markdown. Its first line is its heading. */
    content: string;
  };

  let { content }: Props = $props();

  const title = $derived(content.split("\n", 1)[0].replace(/^#\s*/, ""));

  onMount(() => window.__startup?.finish());
</script>

<svelte:head><title>{title}</title></svelte:head>

<main class="bg-background text-foreground h-dvh overflow-y-auto" data-region="platform-page">
  <div
    class="mx-auto max-w-3xl px-5 py-8 leading-relaxed [&_h1]:mb-4 [&_h1]:text-2xl [&_h1]:font-semibold [&_h2]:mt-8 [&_h2]:mb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_li]:my-1 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6"
  >
    <MessageResponse {content} />
  </div>
</main>

<!-- What the page says is available, the tutor is told too, and the Python
     kernel has; what it says is missing, the tutor is told, and it hasn't. -->
{#snippet saysWhatTheTutorIsTold(
  Page: typeof Self,
  pocket: { page: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.page}><Page content={h.platform} /></div>
  {test(async ({ expect }) => {
    expect(document.title).toBe("How this workspace works");
    const said = pocket.page.textContent!.toLowerCase();
    for (const name of [...h.NEED_ONLY_AN_IMPORT, ...h.NOT_AVAILABLE, ...h.LIMITS]) {
      expect(said, `the page: ${name}`).toContain(name);
      expect(h.toldToTheTutor.toLowerCase(), `the tutor: ${name}`).toContain(name);
    }
    for (const name of h.NEED_ONLY_AN_IMPORT) expect(h.packages, name).toContain(name);
    for (const name of h.NOT_AVAILABLE) expect(h.packages, name).not.toContain(name);
  })}
{/snippet}

<!-- The staff page names every value `changes` can have, and each switch, as
     the settings file spells them. -->
{#snippet namesTheSettings(
  Page: typeof Self,
  pocket: { page: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.page}><Page content={h.tutor} /></div>
  {test(async ({ expect }) => {
    const said = pocket.page.textContent!;
    for (const name of h.SETTINGS) {
      expect(h.settings, `the settings: ${name}`).toContain(name);
      expect(said, `the page: ${name}`).toContain(name);
    }
  })}
{/snippet}
