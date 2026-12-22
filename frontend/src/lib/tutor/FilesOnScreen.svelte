<!--
  @component
  Which files the tutor is told are on screen with the next message: every
  one, side-by-side panels included, a whiteboard or a structured document
  as much as a text file.

  TOLD, NOT SENT. The tutor gets each file's name, its size and where the
  person is in it (the lines in view, the cursor, a selection), or what a
  board or document holds and how much, and reads what it needs with its
  tools, as the files were when the question was asked
  (`llms/tutor/screen.py`). So this shows what the tutor will know the
  person is looking at, not a parcel of files.

  Named rather than counted, and shown against the input, because the
  question it answers is asked before sending: is the thing I am about to
  ask about actually in front of me?

  UNDER A QUESTION ALREADY ASKED, given `sent`, it says too which of those
  files WENT with it, as text or as a picture (the prefill's reads,
  `llms/tutor/prefill.py`): what the tutor was given rather than told of. A
  file that went from off the screen (a tab behind, say) is named after
  the rest. Paths only: what was in them is the tutor's to read.
-->
<script lang="ts">
  import EyeIcon from "@lucide/svelte/icons/eye";
  import FileTextIcon from "@lucide/svelte/icons/file-text";
  import ImageIcon from "@lucide/svelte/icons/image";
  import { Badge } from "../components/ui/badge";
  import * as Tooltip from "../components/ui/tooltip";
  import { nameOf } from "../workspace/paths";
  import type Self from "./FilesOnScreen.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";

  let {
    files,
    sent,
  }: {
    /** Each file on screen as the next message goes, and how many of its runs the terminal shows. */
    files: { path: string; executions: number }[];
    /** For a question already asked: the files that went with it, each as its text or as a picture. */
    sent?: { path: string; picture: boolean }[];
  } = $props();

  /** The files on screen, then any that went with the question from off it. */
  const shown = $derived([
    ...files,
    ...[...new Set((sent ?? []).map((one) => one.path))]
      .filter((path) => !files.some((one) => one.path === path))
      .map((path) => ({ path, executions: 0 })),
  ]);

  /** How `path` went with the question: as text, as a picture, both, or not at all. */
  const wentAs = (path: string) => ({
    text: (sent ?? []).some((one) => one.path === path && !one.picture),
    picture: (sent ?? []).some((one) => one.path === path && one.picture),
  });

  const saying = (path: string) => {
    const { text, picture } = wentAs(path);
    if (text && picture) return "went with the question, as text and as a picture";
    if (text) return "went with the question, as text";
    if (picture) return "went with the question, as a picture";
    return "on screen: named to the tutor, not sent";
  };
</script>

<div
  class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-1 text-xs"
  data-region={sent ? "sent-files" : "files-on-screen"}
>
  <EyeIcon
    class="size-3.5 shrink-0"
    aria-label={sent ? "On screen with this question" : "On screen for the tutor"}
  />
  {#each shown as { path, executions } (path)}
    {@const went = sent ? wentAs(path) : undefined}
    <Tooltip.Provider delayDuration={200}>
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Badge
              {...props}
              variant="secondary"
              class="max-w-40 font-mono {went && !went.text && !went.picture ? 'opacity-60' : ''}"
              data-path={path}
              data-sent={went
                ? [went.text && "text", went.picture && "picture"].filter(Boolean).join(" ") || null
                : null}
            >
              {#if went?.text}
                <FileTextIcon class="size-3 shrink-0" aria-label="sent as text" />
              {/if}
              {#if went?.picture}
                <ImageIcon class="size-3 shrink-0" aria-label="sent as a picture" />
              {/if}
              <span class="truncate">{nameOf(path)}</span>
              <!-- The runs the terminal shows go too: the tutor is told how
                   the latest ended, and can read what they printed. -->
              {#if executions > 0}
                <span class="opacity-70" data-region="screen-file-runs">
                  · {executions}
                  {executions === 1 ? "run" : "runs"}
                </span>
              {/if}
            </Badge>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content side="top" class="font-mono">
          <!-- One element: the tooltip lays its children out apart. -->
          <span>{path}{#if sent}<span class="font-sans">: {saying(path)}</span>{/if}</span>
        </Tooltip.Content>
      </Tooltip.Root>
    </Tooltip.Provider>
  {:else}
    <span data-region="no-files-on-screen">no files in view</span>
  {/each}
</div>

<!--
  Under a question already asked: which files went with it, and how. The one
  whose text went says so, the one too large to send is only named, dimmed,
  and a board whose picture went from a tab behind is named after the files
  on screen.
-->
{#snippet marksWhatWent(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <FilesOnScreen
      files={[
        { path: "main.py", executions: 0 },
        { path: "large.py", executions: 0 },
      ]}
      sent={[
        { path: "main.py", picture: false },
        { path: "left.board", picture: true },
      ]}
    />
  </div>
  {test(({ expect }) => {
    const region = pocket.el.querySelector('[data-region="sent-files"]');
    expect(region).not.toBe(null);
    expect(pocket.el.querySelector('[data-region="files-on-screen"]')).toBe(null);
    const badges = [...pocket.el.querySelectorAll<HTMLElement>("[data-path]")];
    expect(badges.map((one) => [one.dataset.path, one.dataset.sent ?? null])).toEqual([
      ["main.py", "text"],
      ["large.py", null],
      ["left.board", "picture"],
    ]);
    expect(badges[0].querySelector('[aria-label="sent as text"]')).not.toBe(null);
    expect(badges[1].classList.contains("opacity-60")).toBe(true);
    expect(badges[2].querySelector('[aria-label="sent as a picture"]')).not.toBe(null);
  })}
{/snippet}

<!--
  Against the input, with no `sent`, it is as it was: what is on screen, no
  marks, and the region scripts look for.
-->
{#snippet unmarkedBeforeAsking(
  FilesOnScreen: typeof Self,
  pocket: { el: HTMLDivElement },
  test: Test,
)}
  <div bind:this={pocket.el}>
    <FilesOnScreen files={[{ path: "main.py", executions: 2 }]} />
  </div>
  {test(({ expect }) => {
    expect(pocket.el.querySelector('[data-region="files-on-screen"]')).not.toBe(null);
    const badge = pocket.el.querySelector<HTMLElement>('[data-path="main.py"]');
    expect(badge?.dataset.sent).toBe(undefined);
    expect(badge?.classList.contains("opacity-60")).toBe(false);
    expect(badge?.querySelector("[aria-label^='sent']")).toBe(null);
    expect(badge?.textContent).toContain("2");
  })}
{/snippet}
