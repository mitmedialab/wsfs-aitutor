<!--
  @component
  The problem a file is an answer to, rendered as markdown above it. Opens
  expanded; folds to its first line; can be laid over the whole file to read.
-->
<script lang="ts">
  /**
   * What the person was asked to write, above the file they are writing it in.
   *
   * Expanded on mount and collapsible from there. A panel mounts when the file
   * is opened, so "expanded when it opens" is the same statement as "expanded
   * on mount" -- nothing is remembered between openings on purpose: the
   * problem is the first thing to read, every time the file is opened.
   *
   * Capped and scrolled rather than allowed to grow. A long problem otherwise
   * takes the whole panel and pushes the editor -- the thing being worked in
   * -- off the bottom of it.
   *
   * EXPANDABLE, for the reader who has a minute to read it. The expand button
   * lays the problem over the whole file -- editor and terminal both -- and
   * Escape or the button again puts it back. Over rather than instead of: the
   * editor and its splitter stay mounted and keep their sizes, so nothing
   * underneath relays out when the reader comes back. The positioned ancestor
   * is FileView's `.text`, so the chat beside the file -- a timer, say -- stays
   * in view.
   */
  import ChevronDown from "@lucide/svelte/icons/chevron-down";
  import ClipboardList from "@lucide/svelte/icons/clipboard-list";
  import Maximize2 from "@lucide/svelte/icons/maximize-2";
  import Minimize2 from "@lucide/svelte/icons/minimize-2";
  import { MessageResponse } from "../components/ai-elements/message";

  let {
    content,
    label = "The problem",
  }: {
    /** The problem, in markdown. */
    content: string;
    /** What the header calls it. */
    label?: string;
  } = $props();

  let open = $state(true);
  let expanded = $state(false);

  function onkeydown(event: KeyboardEvent) {
    if (expanded && event.key === "Escape") expanded = false;
  }

  /** Streamdown's shadcn base leaves lists unmarked. These are the markers,
   *  and the sizes that keep a problem statement smaller than the code. */
  const PROSE =
    "text-sm leading-relaxed [&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 " +
    "[&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li]:my-1 [&_pre]:text-xs " +
    "[&_code]:text-xs [&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm";

  /** Expanded, it is the only thing on the panel: read at a reading size. */
  const PROSE_EXPANDED =
    "text-base leading-relaxed [&_p]:my-2 [&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-6 " +
    "[&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-6 [&_li]:my-1 [&_pre]:text-sm " +
    "[&_code]:text-sm [&_h1]:text-base [&_h2]:text-base [&_h3]:text-base";

  /**
   * The first line of it, for the collapsed bar -- so a header that is folded
   * away still says which problem it is folded away from. Markdown's markers
   * are stripped rather than rendered: this is one line of plain text in a
   * row that has no room to be anything else.
   */
  const opening = $derived(
    (content
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("```")) ?? "")
      // `$` joins the markers for the same reason the rest are here: this row
      // renders nothing, so a delimiter left in it is punctuation the reader
      // has to look past rather than maths they get to read.
      .replace(/[*_`#>$]/g, "")
      .trim(),
  );
</script>

<svelte:window {onkeydown} />

<section
  class="flex min-h-0 min-w-0 flex-col border-b {expanded
    ? 'bg-background absolute inset-0 z-[150]'
    : 'bg-muted/40'}"
  data-region="problem-header"
  data-expanded={expanded}
>
  <div class="flex w-full shrink-0 items-stretch">
    <button
      type="button"
      class="hover:bg-muted/70 flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left disabled:cursor-default disabled:hover:bg-transparent"
      data-region="problem-header-toggle"
      aria-expanded={open}
      disabled={expanded}
      onclick={() => (open = !open)}
    >
      <ChevronDown
        class="text-muted-foreground size-3.5 shrink-0 transition-transform duration-150 {open
          ? ''
          : '-rotate-90'}"
      />
      <ClipboardList class="text-muted-foreground size-3.5 shrink-0" />
      <!-- A span rather than a heading: a button may only hold phrasing
           content, and this one is the whole bar so that the target is the bar. -->
      <span
        class="text-muted-foreground shrink-0 font-semibold tracking-[0.08em] uppercase text-(length:--text-2xs)"
      >
        {label}
      </span>
      {#if !open}
        <!-- Only when folded: open, it would repeat the line underneath it. -->
        <span class="text-muted-foreground/80 truncate text-xs" data-region="problem-header-opening">
          {opening}
        </span>
      {/if}
    </button>
    <!-- Beside the bar rather than in it: a button cannot hold a button. -->
    <button
      type="button"
      class="hover:bg-muted/70 text-muted-foreground hover:text-foreground flex shrink-0 items-center gap-1.5 px-3 py-1.5 text-xs"
      data-region="problem-header-expand"
      aria-pressed={expanded}
      title={expanded ? "Back to the code (Esc)" : "Expand the problem to fill the panel"}
      onclick={() => {
        expanded = !expanded;
        open = true;
      }}
    >
      {#if expanded}
        <Minimize2 class="size-3.5" />
        <span>Back to the code</span>
      {:else}
        <Maximize2 class="size-3.5" />
        <span>Expand</span>
      {/if}
    </button>
  </div>

  {#if open || expanded}
    <div
      class="min-h-0 min-w-0 overflow-x-hidden overflow-y-auto {expanded
        ? 'mx-auto w-full max-w-3xl flex-1 px-6 pt-2 pb-8'
        : 'max-h-56 px-3 pt-0.5 pb-3'}"
      data-region="problem-header-body"
    >
      <MessageResponse {content} class={expanded ? PROSE_EXPANDED : PROSE} />
    </div>
  {/if}
</section>
