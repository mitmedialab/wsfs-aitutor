<!--
  @component
  A course's or an activity's own files, as the workspace shows them, framed
  in a panel: the file tree, the editors, a file dropped on the tree uploaded,
  and `settings.json` as its form. The page in the frame is `/app/embed/`;
  `lib/embedded.ts` says why a frame and not the workspace mounted here.

  A different activity or course is a different page in a new frame, so
  nothing of the last one's is left open. `onchange` hears, once they have
  settled (`settle` ms after the last), that the files changed, by anybody.
  Fills its parent's height.
-->
<script lang="ts">
  import { framedUrl, saysChanged, type FramedFiles } from "$lib/embedded";
  import type Self from "./FilesFrame.svelte";
  import type { Test } from "../../../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "../panel.harness";

  interface Props {
    /** Whose files, and which to open first. */
    framedFiles: FramedFiles;
    /** What the frame is called, to a screen reader: "The activity's files". */
    title: string;
    /** Told when the files have changed, once they stop changing for `settle` ms. */
    onchange?: () => void;
    /** How long the files must stay unchanged before `onchange` is told. */
    settle?: number;
  }

  let { framedFiles, title, onchange, settle = 2000 }: Props = $props();

  const src = $derived(framedUrl(framedFiles));

  let frame = $state<HTMLIFrameElement>();

  $effect(() => {
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const onMessage = (message: MessageEvent) => {
      if (!saysChanged(message, frame)) return;
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => onchange?.(), settle);
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      clearTimeout(settleTimer);
    };
  });
</script>

<div class="flex h-full min-h-0 flex-col gap-1">
  <div class="flex justify-end text-xs">
    <a class="link link-hover" href={src} target="_blank" rel="noopener" data-region="files-frame-tab">
      Open in a tab of its own
    </a>
  </div>
  {#key src}
    <iframe
      bind:this={frame}
      {src}
      {title}
      class="min-h-0 w-full flex-1 rounded-box border border-base-300"
      data-region="files-frame"
    ></iframe>
  {/key}
</div>

<!-- TESTS -->

<!--
  The frame opens the files named, at the address the framed page reads; a
  change said from inside it is heard once the changes settle, and only from
  that frame.
-->
{#snippet hearsItsOwnFrameSettle(
  FilesFrame: typeof Self,
  pocket: { el: HTMLDivElement },
  h: typeof harness,
  test: Test,
)}
  {@const heard = [] as string[]}
  <div bind:this={pocket.el} style="height: 20rem">
    <FilesFrame
      framedFiles={{ files: "activity", activity: "E1", open: "settings.json" }}
      title="The activity's files"
      settle={20}
      onchange={() => heard.push("changed")}
    />
  </div>
  {test(async ({ expect }) => {
    const frame = pocket.el.querySelector<HTMLIFrameElement>('[data-region="files-frame"]')!;
    expect(frame.getAttribute("src")).toBe("/app/embed/?files=activity&activity=E1&open=settings.json");
    expect(frame.getAttribute("title")).toBe("The activity's files");
    expect(pocket.el.querySelector('[data-region="files-frame-tab"]')?.getAttribute("href")).toBe(
      frame.getAttribute("src"),
    );

    const say = (source: Window | null, type = "wsfs-aitutor:files-changed", origin = window.location.origin) =>
      window.dispatchEvent(new MessageEvent("message", { data: { type }, origin, source }));

    say(frame.contentWindow);
    say(frame.contentWindow);
    say(frame.contentWindow);
    expect(heard).toEqual([]);
    await h.sleep(60);
    expect(heard).toEqual(["changed"]);

    say(window);
    say(frame.contentWindow, "something else");
    say(frame.contentWindow, undefined, "https://elsewhere.example");
    await h.sleep(60);
    expect(heard).toEqual(["changed"]);
  })}
{/snippet}
