<!--
  @component
  A change to a document on screen the tutor offered (`edit_document`), as a
  card in its answer. It lists what would change, a line each; Apply makes the
  change in the file the call named (`data.path`, resolved from its
  `file_path` when it was offered), if that file is still open here, whichever
  panel is in front; Dismiss puts the card away. Nothing changes until the
  student clicks.

  When the student lets the tutor change their files without asking
  (`consent.svelte.ts`), the change was made as the tutor asked: the card
  says so, with no buttons.

  What the student pressed is told to `recordChoice`, which keeps it with the
  transcript (`Conversation.recordChoice`). Read back after a reload (`part.choice`),
  the card is as they left it: applied or dismissed, with no buttons.
-->
<script lang="ts" module>
  /** Up to this many characters of a value are shown in a line. */
  const PREVIEW_CHARS = 80;

  const brief = (value: unknown) => {
    const text = typeof value === "string" ? `“${value}”` : JSON.stringify(value) ?? "";
    return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text;
  };

  const place = (path: unknown) => (Array.isArray(path) ? path.join(".") : String(path ?? ""));

  /** Something new for a document: a whiteboard's item by its type and what it says, anything else as it is written. */
  const describeNew = (value: any) => {
    if (typeof value?.type !== "string") return brief(value);
    const says = value.text ?? value.latex ?? value.title ?? value.caption;
    return says ? `${value.type} ${brief(String(says))}` : value.type;
  };

  /** What an `edit_document` call would do, a line each, as the card lists it. */
  export const changeLines = (edits: unknown): string[] =>
    (Array.isArray(edits) ? edits : []).map((edit) => {
      switch (edit?.op) {
        case "set":
          return `set ${place(edit.path)} to ${brief(edit.value)}`;
        case "insert":
          return `insert into ${place(edit.path)}${edit.index === undefined ? "" : ` at ${edit.index}`}: ${describeNew(edit.value)}`;
        case "add":
          return `add ${edit.key} to ${place(edit.path)}: ${brief(edit.value)}`;
        case "remove":
          return `remove ${place(edit.path)}`;
        case "move":
          return `move ${place(edit.path)} item ${edit.from} to ${edit.to}`;
        default:
          return brief(edit);
      }
    });
</script>

<script lang="ts">
  import type { Choice, Part } from "./conversation.svelte";
  import type { DocEdit } from "../json/document";
  import { editDocument, type ChangeOutcome } from "./tools";
  import type Self from "./ProposedAction.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./ProposedAction.harness";

  type Props = {
    /** The call, and its result once the tutor has it. */
    part: Extract<Part, { type: "tool" }>;
    /** What makes the change. The named document's, open here ({@link editDocument}), when not given. */
    make?: (edits: DocEdit[], path: string, stamp?: string) => Promise<ChangeOutcome>;
    /** Told when the student applies it (and it worked) or dismisses it. */
    recordChoice?: (choice: Choice) => void;
  };
  let { part, make = editDocument, recordChoice }: Props = $props();

  const data = $derived((part.result?.data ?? {}) as { path?: string; status?: string; stamp?: string });
  const path = $derived(String(data.path ?? ""));
  const why = $derived(String(part.input.why ?? "").trim());
  const lines = $derived(changeLines(part.input?.edits));
  const wasMadeAtOnce = $derived(part.result?.ok === true && data.status === "applied");

  type Stage = "waiting" | "refused" | "offered" | "applying" | "applied" | "dismissed" | "failed";
  let choice = $state<"applying" | "applied" | "dismissed" | "failed">();
  let failure = $state("");
  /** Pressed in this page, or else on an earlier visit, as the transcript says. */
  const stage: Stage = $derived(
    choice ??
      part.choice ??
      (part.result === undefined ? "waiting" : !part.result.ok ? "refused" : wasMadeAtOnce ? "applied" : "offered"),
  );

  const apply = async () => {
    choice = "applying";
    const result = await make((part.input?.edits ?? []) as DocEdit[], path, data.stamp);
    if (!result.ok) failure = result.problems ?? result.text;
    // Applied in part is applied: pressed again, what was made would be made twice.
    choice = result.ok || result.partly ? "applied" : "failed";
    if (choice === "applied") recordChoice?.("applied");
  };

  const dismiss = () => {
    choice = "dismissed";
    recordChoice?.("dismissed");
  };

  const status = $derived(
    stage === "applied"
      ? wasMadeAtOnce && !choice
        ? "Made without asking, as you allow."
        : failure
          ? `Applied in part. Not made: ${failure}`
          : "Applied."
      : stage === "failed"
        ? `Not applied: ${failure}`
        : stage === "applying"
          ? "Applying…"
          : stage === "dismissed"
            ? "Dismissed."
            : "",
  );
</script>

<div
  class="my-2 w-full shrink-0 overflow-hidden rounded-md border"
  data-region="tool-proposal"
  data-state={stage}
  data-path={path}
  data-tool={part.name}
>
  <div class="text-muted-foreground border-b px-2 py-1 text-xs">
    {#if stage === "waiting"}
      The tutor is suggesting a change…
    {:else}
      Suggested change to <code class="text-foreground">{path}</code>
    {/if}
  </div>
  {#if why}
    <p class="px-2 py-1 text-xs">{why}</p>
  {/if}
  {#if stage === "refused"}
    <p class="text-destructive px-2 py-1 text-xs" data-region="proposal-refused">
      The tutor's suggestion did not fit: {part.result?.text}
    </p>
  {:else if stage !== "dismissed" && lines.length}
    <ul class="bg-muted/40 max-h-48 overflow-auto border-y px-2 py-1 text-[11px] leading-snug" data-region="proposal-lines">
      {#each lines as line, i (i)}
        <li class="break-words">{line}</li>
      {/each}
    </ul>
  {/if}
  {#if stage === "offered" || stage === "applying" || stage === "failed"}
    <div class="flex items-center gap-2 px-2 py-1">
      <button
        type="button"
        class="bg-primary text-primary-foreground rounded px-2 py-0.5 text-xs disabled:opacity-50"
        disabled={stage === "applying"}
        onclick={apply}
        data-region="proposal-apply"
      >
        Apply
      </button>
      <button
        type="button"
        class="hover:bg-muted rounded border px-2 py-0.5 text-xs disabled:opacity-50"
        disabled={stage === "applying"}
        onclick={dismiss}
        data-region="proposal-dismiss"
      >
        Dismiss
      </button>
      {#if status}
        <span
          class="min-w-0 flex-1 text-xs {stage === 'failed' ? 'text-destructive' : 'text-muted-foreground'}"
          data-region="proposal-status">{status}</span
        >
      {/if}
    </div>
  {:else if status}
    <p class="text-muted-foreground px-2 py-1 text-xs" data-region="proposal-status">{status}</p>
  {/if}
</div>

<!--
  TESTS. Nothing changes until Apply; Dismiss changes nothing; a change made
  at once offers no buttons; a file no longer open says so.
-->
{#snippet aChangeIsAppliedOnlyWhenPressed(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.ADD} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(recorder.calls).toEqual([]);
    expect(h.linesOf(pocket.card)).toEqual(["insert into items: note “x = 3”", "insert into items: math “y=2x”"]);
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(recorder.calls).toEqual(["lesson.board"]);
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(h.statusOf(pocket.card)).toBe("Applied.");
    expect(recorder.choices).toEqual(["applied"]);
  })}
{/snippet}

{#snippet dismissedChangesNothing(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.EDIT} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(h.linesOf(pocket.card)).toEqual(["set cards[2].back to “Paris”", "remove cards.4"]);
    h.press(pocket.card, "proposal-dismiss");
    await h.settle();
    expect(recorder.calls).toEqual([]);
    expect(h.stateOf(pocket.card)).toBe("dismissed");
    expect(recorder.choices).toEqual(["dismissed"]);
  })}
{/snippet}

{#snippet saysWhyItWasNotApplied(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder({ ok: false, text: "deck.cards is not open here." })}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.EDIT} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(h.stateOf(pocket.card)).toBe("failed");
    expect(h.statusOf(pocket.card)).toBe("Not applied: deck.cards is not open here.");
    expect(recorder.choices).toEqual([]);
  })}
{/snippet}

{#snippet appliedInPartIsNotOfferedAgain(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder({ ok: false, text: "…", problems: "remove cards[4]: nothing there", partly: true })}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.EDIT} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Applied in part. Not made: remove cards[4]: nothing there");
    expect(recorder.choices).toEqual(["applied"]);
  })}
{/snippet}

{#snippet madeAtOnceOffersNothing(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.EDIT_MADE_AT_ONCE} make={recorder.make} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(pocket.card.querySelector('[data-region="proposal-apply"]')).toBe(null);
    expect(h.statusOf(pocket.card)).toBe("Made without asking, as you allow.");
  })}
{/snippet}

<!-- Read back after a reload, a card is as the student left it, with no buttons. -->
{#snippet appliedBeforeStaysApplied(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.APPLIED_ADD} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Applied.");
    expect([recorder.calls, recorder.choices]).toEqual([[], []]);
  })}
{/snippet}

{#snippet dismissedBeforeStaysDismissed(
  ProposedAction: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const recorder = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedAction part={h.DISMISSED_EDIT} make={recorder.make} recordChoice={recorder.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("dismissed");
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Dismissed.");
  })}
{/snippet}
