<!--
  @component
  The row along the top of an open file: the offer of its history, how it
  is syncing, and the switches that apply to it -- language features, the
  text, what is drawn from it or both, the text beside a drawn document, the
  text size, and maximize. Drawn by `FileView.svelte` before anything knows what the file
  holds, so nothing moves when the content arrives.

  ```svelte
  <FileToolbar {openFile} visual={false} {textSize} bind:historyShown />
  ```
-->
<script lang="ts">
  import { Editor } from "../editors/code";
  import HistoryIcon from "@lucide/svelte/icons/history";
  import Maximize from "@lucide/svelte/icons/maximize-2";
  import Minimize from "@lucide/svelte/icons/minimize-2";
  import Braces from "@lucide/svelte/icons/braces";
  import Code from "@lucide/svelte/icons/code";
  import Columns from "@lucide/svelte/icons/columns-2";
  import Eye from "@lucide/svelte/icons/eye";
  import SyncState from "./SyncState.svelte";
  import TextSizeSlider from "./shell/TextSizeSlider.svelte";
  import { Button } from "../components/ui/button";
  import { COMMAND_KEY } from "../command-key";
  import type { BesideView, DocumentView } from "../documents/views";
  import type { Face, Faces } from "./faces.svelte";
  import type { Maximization } from "./maximized.svelte";
  import type { OpenFile } from "./open-file.svelte";
  import type { TextSize } from "./textsize.svelte";

  let {
    openFile,
    visual,
    opensIn = undefined,
    form = false,
    board = false,
    beside = undefined,
    faces = undefined,
    textSize,
    maximization = undefined,
    historyShown = $bindable(false),
    textShown = $bindable(false),
  }: {
    /** The file this row is about. Most of the row waits for its text. */
    openFile: OpenFile;
    /** Drawn by an editor of its own, whose text is shown only when asked. */
    visual: boolean;
    /** That editor, if it has one. */
    opensIn?: DocumentView;
    /** A file the app acts on, drawn as a form (`lib/editors/settings`). */
    form?: boolean;
    /** A whiteboard, which names its text differently. */
    board?: boolean;
    /** What is drawn from the text, for a file that opens as text and has something. */
    beside?: BesideView;
    /** Which of the two is shown, set by the three buttons. */
    faces?: Faces;
    /** The size the panel's text is drawn at, which the slider sets. */
    textSize: TextSize;
    /** Whether the documents have the whole workspace; no button without it. */
    maximization?: Maximization;
    /** Whether the file's history is open: set by the offer. */
    historyShown?: boolean;
    /** Whether a drawn document's text is shown beside it. */
    textShown?: boolean;
  } = $props();

  const isTextShown = $derived(visual ? textShown : faces?.shown !== "drawn");
</script>

<!-- Chrome: this row is about the file rather than part of it, and a
     history offer at 35px would take the rows the code needs. -->
<div
  class="@container flex shrink-0 items-center gap-1 border-b pr-2"
  data-region="file-toolbar"
  data-text-scale="chrome"
>
  {#if openFile.sharedText}
    <button
      type="button"
      class="text-muted-foreground hover:bg-muted/60 flex min-w-0 flex-1 items-center gap-2 px-3 py-1.5 text-left text-xs"
      data-region="history-offer"
      onclick={() => (historyShown = true)}
    >
      <HistoryIcon class="size-3.5 shrink-0" />
      <span class="truncate">
        Missing something, or want to see how this looked before?
        <span class="underline underline-offset-2">
          Open this file's history
        </span>
      </span>
    </button>
  {:else}
    <span class="min-w-0 flex-1"></span>
  {/if}
  <!--
    THE SYNC STATE SITS IN THE CHROME ROW, not over the code.

    It has to be visible at the moment somebody notices their file change,
    and it must not itself move the file to say so -- this row is on screen
    either way, so nothing it does costs the editor a line. It reads as
    chrome rather than as an alarm on purpose: the floating `trouble` notice
    over the editor is what interrupts, and this is what is simply always
    true.
  -->
  <SyncState file={openFile.sharedText} />

  {#if openFile.sharedText && isTextShown}
    <!-- One setting for every editor, so it sits in each file's toolbar
         rather than being hunted for elsewhere. See `features.svelte.ts`. -->
    <label
      class="text-muted-foreground hover:text-foreground flex min-w-0 cursor-pointer items-center gap-1.5 px-1 text-xs select-none"
      title="Language features: completions as you type, and help when you hover"
      data-region="language-features"
    >
      <input
        type="checkbox"
        class="accent-primary size-3.5 shrink-0 cursor-pointer"
        data-region="language-features-toggle"
        checked={Editor.languageFeatures.enabled}
        onchange={(event) =>
          (Editor.languageFeatures.enabled = event.currentTarget.checked)}
      />
      <!-- The words give way in a narrow panel, before a button is pushed off its end. -->
      <span class="truncate">Language features</span>
    </label>
  {/if}
  {#if beside && faces && openFile.sharedText}
    <div class="flex shrink-0" role="group" aria-label="How this file is shown" data-region="faces">
      {@render faceButton("text", "The text only", Code)}
      <!-- Not offered where they don't fit. See `Faces`. -->
      {#if !faces.isNarrow}
        {@render faceButton("both", `The text and its ${beside.noun} side by side`, Columns)}
      {/if}
      {@render faceButton("drawn", `The ${beside.noun} only${beside.standsForText ? ` (${COMMAND_KEY}+Shift+V, and again to go back)` : ""}`, Eye)}
    </div>
  {/if}
  {#if (opensIn || form) && openFile.sharedText}
    <Button
      size="icon-xs"
      variant="ghost"
      class="shrink-0"
      aria-pressed={textShown}
      title={board
        ? textShown
          ? "Hide this board's text"
          : "Show this board's text beside it -- the JSON the drawing is made of"
        : !opensIn
          ? textShown
            ? "Hide this file's text"
            : "Show this file's text beside the form -- the JSON it is"
          : textShown
            ? `Hide this ${opensIn.name}'s text`
            : `Show this ${opensIn.name}'s text beside it -- the JSON it is`}
      onclick={() => (textShown = !textShown)}
      data-region="board-text-toggle"
    >
      <Braces />
    </Button>
  {/if}
  {#if !visual || textShown}
    <TextSizeSlider size={textSize} label="File text size" />
  {/if}
  <!--
    MAXIMIZE, OFFERED HERE AS WELL AS ON THE TAB.

    Double-clicking the tab is the gesture people bring with them from every
    other editor, and it is also invisible: nothing on screen says it is
    there. This button says it, and it is the way BACK for somebody who
    arrived by the gesture -- with the tree and the tutor hidden, the tab is
    still on screen, but a person who does not know what they double-clicked
    is a person looking for a button.
  -->
  {#if maximization}
    {@const on = maximization.on}
    <Button
      size="icon-xs"
      variant="ghost"
      class="shrink-0"
      aria-pressed={on}
      title={on
        ? "Show the explorer and the tutor again (or double-click the tab)"
        : "Give the editor the whole workspace (or double-click the tab)"}
      onclick={maximization.toggle}
      data-region="maximize"
    >
      {#if on}
        <Minimize />
      {:else}
        <Maximize />
      {/if}
    </Button>
  {/if}
</div>

{#snippet faceButton(face: Face, title: string, Icon: typeof Eye)}
  <Button
    size="icon-xs"
    variant={faces?.shown === face ? "secondary" : "ghost"}
    aria-pressed={faces?.shown === face}
    {title}
    onclick={() => faces?.choose(face)}
    data-region="face-{face}"
  >
    <Icon />
  </Button>
{/snippet}
