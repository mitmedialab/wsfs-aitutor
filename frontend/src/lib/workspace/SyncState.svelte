<!--
  @component
  A word or two in the editor's toolbar for whether what is on screen is on
  the server yet, with the reason in its title. Which words, and when, is
  `saved.ts`. Always there, so it never moves the code.

  ```svelte
  <SyncState file={openFile.sharedText} />
  ```
-->
<script lang="ts">
  /**
   * WHY THIS EXISTS. A file is on screen before the server has said what it
   * says: as this browser last read it, or as this machine's own copy of its
   * document has it when the server is out of reach. Then the server answers,
   * and the text on screen changes under whoever is reading it.
   *
   * That is the whole of what students reported as "somebody else edited my
   * work". Nobody did. What they saw was their own file at an earlier moment,
   * for a second or two, and then the file. What was missing was anything on
   * screen that said so, which left "an edit I did not make" as the only
   * available explanation.
   *
   * SO IT IS SAID AT REST, not only when something is wrong. A person who has
   * just watched their code change does not need an interruption -- they need
   * somewhere to look that tells them what just happened, and it has to be
   * there BEFORE they look, which means it has to be there always.
   *
   * IT MUST NOT MOVE THE CODE. It lives in the toolbar row, which is on screen
   * whatever this says, so no state of this pushes a line of the file
   * anywhere. That rules out the obvious design -- a banner that appears while
   * syncing -- because that banner would shift every line down at exactly the
   * moment the reader is trying to work out whether the lines changed.
   *
   * LOOKED AT TWICE A SECOND, rather than told. What it says is a matter of
   * how long something has waited, and waiting announces nothing: a server
   * that never answers and a socket that died quietly are both silence.
   */
  import { untrack } from "svelte";
  import CutOffIcon from "@lucide/svelte/icons/cloud-off";
  import LateIcon from "@lucide/svelte/icons/cloud-alert";
  import ReplacedIcon from "@lucide/svelte/icons/triangle-alert";
  import SavingIcon from "@lucide/svelte/icons/cloud-upload";
  import SyncedIcon from "@lucide/svelte/icons/cloud-check";
  import SyncingIcon from "@lucide/svelte/icons/refresh-cw";
  import { describe, type State } from "./saved";
  import type Self from "./SyncState.svelte";
  import type { SharedTextFile } from "./open-file.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./SyncState.harness.svelte";

  type Params = {
    /** The open file, once it has its text. */
    file: Pick<SharedTextFile, "dirty" | "room" | "readonly" | "unansweredSince"> | undefined;
  };

  let { file }: Params = $props();

  const LOOK_EVERY_MS = 500;

  /** Since when the room's connection has been away. */
  let cutOffSince: number | undefined;

  const judge = (now: number): State => {
    const room = file?.room;
    if (room?.isLive ?? true) cutOffSince = undefined;
    else cutOffSince ??= now;
    return describe(
      {
        unansweredSince: file?.unansweredSince(),
        isOpen: room?.ready ?? false,
        isCaughtUp: room === undefined || room.isCaughtUp,
        notInFileSince: room?.notInFileSince(),
        refusal: room?.refusal(),
        cutOffSince,
        isReadonly: file?.readonly ?? false,
        replacedBy: room?.replacement === undefined ? undefined : room.replacement.mime,
      },
      now,
    );
  };

  let shown = $state.raw(untrack(() => judge(Date.now())));

  /**
   * "Saving" gives way only to an answer that holds for a whole look.
   * Somebody typing steadily is answered between two keys every couple of
   * seconds, and the word would blink at them each time.
   */
  let isAnswerNew = true;
  const look = () => {
    const next = judge(Date.now());
    const isAnswered = next.look === "settled" || next.look === "cut-off";
    const isHeld = isAnswered && shown.look === "saving" && isAnswerNew;
    isAnswerNew = !isAnswered;
    if (!isHeld) shown = next;
  };

  $effect(() => {
    const timer = setInterval(look, LOOK_EVERY_MS);
    return () => clearInterval(timer);
  });
  // The first key is answered at once rather than at the next look.
  $effect(() => {
    if (file?.dirty) untrack(look);
  });

  /** The label, and what somebody has to do. */
  const saying = $derived(shown.label + (shown.advice ? `: ${shown.advice}` : ""));

  /**
   * What a screen reader is told as it happens. Not every "Saving" and back,
   * which is each pause in somebody's typing.
   */
  let announcement = $state("");
  $effect(() => {
    if (shown.look !== "saving") announcement = saying;
  });

  const COLORS = {
    settled: "text-muted-foreground/70",
    saving: "text-muted-foreground/70",
    "cut-off": "text-muted-foreground",
    working: "text-amber-700 dark:text-amber-400",
    late: "text-amber-700 dark:text-amber-400",
    stuck: "text-destructive",
  } as const;

  const ICONS = {
    settled: SyncedIcon,
    saving: SavingIcon,
    "cut-off": CutOffIcon,
    working: SyncingIcon,
    late: LateIcon,
    stuck: ReplacedIcon,
  } as const;

  const Icon = $derived(ICONS[shown.look]);
</script>

<!--
  `title` rather than a tooltip component: this has to be readable by somebody
  who is confused and hunting, including via a screen reader, and it must not
  need a hover to be *present*. What somebody has to DO is not left to the
  title: it is on screen, beside the label. In a narrow panel its end gives way,
  before a button of the row is pushed off the panel, and the title has all of it.
-->
<span
  class="flex min-w-0 items-center gap-1 px-1.5 text-xs whitespace-nowrap {COLORS[shown.look]}"
  data-region="sync-state"
  data-sync={shown.label.toLowerCase().replace(/[ ,]+/g, "-")}
  title="{saying}. {shown.why}"
>
  <!-- Spun only while it is catching up, so that a still icon means a still
       file. `motion-reduce` because a permanent spinner is exactly the thing
       a person who turned animation off turned it off for. -->
  <Icon
    class="size-3.5 shrink-0 {shown.look === 'working' ? 'animate-spin motion-reduce:animate-none' : ''}"
  />
  <span class="truncate">{saying}</span>
</span>
<span class="sr-only" aria-live="polite" data-region="sync-announcement">{announcement}</span>

<!--
  A file that opens says so in a word, which fits any panel, and in its title that
  it can't be typed in yet.
  Typing says "Saving" at once and "Synced" when it is answered, and neither
  is announced; a save nobody answers says so, with what to do, and is.
-->
{#snippet isShortWhileAFileOpens(
  SyncState: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  <div bind:this={pocket.panel}><SyncState file={h.openingFile()} /></div>
  {test(async ({ expect }) => {
    await h.sleep(20);
    expect(h.said(pocket.panel)).toEqual({ shown: "Syncing", announced: "Syncing" });
    expect(h.titleOf(pocket.panel)).toContain("You can type once it is here.");
  })}
{/snippet}

{#snippet saysWhatTheServerAnswered(
  SyncState: typeof Self,
  pocket: { panel: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const file = h.standInFile()}
  <div bind:this={pocket.panel}><SyncState {file} /></div>
  {test(async ({ expect }) => {
    const said = () => h.said(pocket.panel);
    await h.sleep(20);
    expect(said()).toEqual({ shown: "Synced", announced: "Synced" });
    file.type();
    await h.sleep(20);
    expect(said()).toEqual({ shown: "Saving", announced: "Synced" });
    file.answer();
    await h.sleep(300);
    file.type();
    await h.sleep(300);
    expect(said()).toEqual({ shown: "Saving", announced: "Synced" });
    file.answer();
    await h.sleep(1_100);
    expect(said()).toEqual({ shown: "Synced", announced: "Synced" });
    file.type(6_000);
    await h.sleep(600);
    expect(said()).toEqual({
      shown: "Not saved yet: keep this page open",
      announced: "Not saved yet: keep this page open",
    });
    file.answer();
    await h.sleep(1_100);
    expect(said()).toEqual({ shown: "Synced", announced: "Synced" });
  })}
{/snippet}
