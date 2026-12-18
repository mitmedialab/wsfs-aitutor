<!--
  @component
  A change the tutor offered, as a card in its answer: `propose_edit` (the
  lines out and the lines in) or `create_file` (the new file). Apply (or
  Create) makes the change; Dismiss puts the card away. Nothing changes
  until the student clicks.

  An applied edit is one step in the editor's undo history, so one Ctrl-Z
  takes it back. The card checks the file again when Apply is pressed: if
  the student has changed those lines since, it says so and changes nothing.

  What the student pressed is told to `recordChoice`, which keeps it with the
  transcript (`Conversation.recordChoice`). Read back after a reload (`part.choice`),
  the card is as they left it: applied or dismissed, with no buttons.

  When the student lets the tutor change their files without asking
  (`consent.svelte.ts`), the change was made as the tutor asked: the card
  says so, with no buttons.
-->
<script lang="ts">
  import { code, lineDiff, type ApplyResult, type CodeHands } from "./code.svelte";
  import type { Choice, Part } from "./conversation.svelte";
  import type Self from "./ProposedChange.svelte";
  import type { Test } from "../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./ProposedChange.harness";

  type Props = {
    /** The `propose_edit` or `create_file` call, and its result once the tutor has it. */
    part: Extract<Part, { type: "tool" }>;
    /** What applies it. The open workspace's ({@link code}) when not given. */
    hands?: CodeHands;
    /** Told when the student applies it (and it worked) or dismisses it. */
    recordChoice?: (choice: Choice) => void;
  };
  let { part, hands, recordChoice }: Props = $props();

  /** Lines of a new file shown before the rest is folded away. */
  const PREVIEW_LINES = 40;

  const isNewFile = $derived(part.name === "create_file");
  const data = $derived((part.result?.data ?? {}) as { path?: string; line?: number; status?: string });
  /** Made when the tutor asked, because the student lets it change their files without asking. */
  const wasMadeAtOnce = $derived(part.result?.ok === true && data.status === "applied");
  /** The path as the browser resolved it when the tutor proposed; the tutor's own until then. */
  const path = $derived(String(data.path ?? part.input.path ?? ""));
  const why = $derived(String(part.input.why ?? "").trim());

  const lines = $derived(
    isNewFile
      ? String(part.input.content ?? "")
          .replace(/\n$/, "")
          .split("\n")
          .map((text) => ({ kind: "+" as const, text }))
      : lineDiff(String(part.input.find ?? ""), String(part.input.replace ?? "")),
  );
  let unfolded = $state(false);
  const visibleLines = $derived(isNewFile && !unfolded ? lines.slice(0, PREVIEW_LINES) : lines);

  type Stage = "waiting" | "refused" | "offered" | "applying" | "applied" | "dismissed" | "failed";
  let choice = $state<"applying" | "applied" | "dismissed" | "failed">();
  let failure = $state("");
  /** Pressed in this page, or else on an earlier visit, as the transcript says. */
  const stage: Stage = $derived(
    choice ??
      part.choice ??
      (part.result === undefined ? "waiting" : !part.result.ok ? "refused" : wasMadeAtOnce ? "applied" : "offered"),
  );
  /** Applied on an earlier visit: the editor's undo history went with that page. */
  const wasAppliedBefore = $derived(!choice && part.choice === "applied");

  const apply = async () => {
    const activeHands = hands ?? code.current;
    if (!activeHands) {
      choice = "failed";
      failure = "The workspace is not open here.";
      return;
    }
    choice = "applying";
    let outcome: ApplyResult;
    try {
      outcome = isNewFile
        ? await activeHands.create(path, String(part.input.content ?? ""))
        : await activeHands.apply(path, String(part.input.find ?? ""), String(part.input.replace ?? ""));
    } catch (reason) {
      outcome = { ok: false, why: reason instanceof Error ? reason.message : String(reason) };
    }
    if (outcome.ok) {
      choice = "applied";
      recordChoice?.("applied");
    } else {
      choice = "failed";
      failure = outcome.why;
    }
  };

  const dismiss = () => {
    choice = "dismissed";
    recordChoice?.("dismissed");
  };

  const stageLabels: Record<Stage, string> = {
    waiting: "",
    refused: "",
    offered: "",
    applying: "Applying…",
    applied: "",
    dismissed: "Dismissed.",
    failed: "",
  };
  const status = $derived(
    stage === "applied"
      ? isNewFile
        ? `Created ${path}${wasMadeAtOnce && !choice ? " without asking, as you allow" : ""}.`
        : wasAppliedBefore
          ? "Applied."
          : `Applied${wasMadeAtOnce && !choice ? " without asking, as you allow" : ""}. Ctrl+Z in the editor takes it back.`
      : stage === "failed"
        ? `Not applied: ${failure}`
        : stageLabels[stage],
  );
</script>

<div
  class="my-2 w-full shrink-0 overflow-hidden rounded-md border"
  data-region="tool-proposal"
  data-state={stage}
  data-path={path}
>
  <div class="text-muted-foreground border-b px-2 py-1 text-xs">
    {isNewFile ? "Suggested new file" : "Suggested change to"}
    <code class="text-foreground">{path}</code>{#if !isNewFile && data.line}, line {data.line}{/if}
  </div>
  {#if why}
    <p class="px-2 py-1 text-xs">{why}</p>
  {/if}
  {#if stage === "refused"}
    <p class="text-destructive px-2 py-1 text-xs" data-region="proposal-refused">
      The tutor's suggestion did not fit: {part.result?.text}
    </p>
  {:else if stage !== "dismissed"}
    <pre
      class="bg-muted/40 max-h-72 overflow-auto border-y py-1 text-[11px] leading-snug"
      data-region="proposal-diff"><code
        >{#each visibleLines as line, i (i)}<span
            class="block px-2 whitespace-pre {line.kind === '-'
              ? 'bg-red-500/15 text-red-900 dark:text-red-200'
              : line.kind === '+'
                ? 'bg-green-500/15 text-green-900 dark:text-green-200'
                : ''}"
            data-kind={line.kind}
            >{line.kind} {line.text}</span
          >{/each}</code
      ></pre>
    {#if lines.length > visibleLines.length}
      <button
        type="button"
        class="text-muted-foreground px-2 py-0.5 text-xs underline"
        onclick={() => (unfolded = true)}
      >
        {lines.length - visibleLines.length} more lines
      </button>
    {/if}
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
        {isNewFile ? "Create" : "Apply"}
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
  TESTS. The student is in charge: nothing changes until they press Apply,
  Dismiss changes nothing, and a proposal the browser refused offers no
  button at all.
-->
{#snippet aChangeIsAppliedOnlyWhenPressed(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.EDIT} hands={hands.hands} recordChoice={hands.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(hands.calls).toEqual([]);
    expect(h.diffOf(pocket.card)).toEqual(["-     return sum(xs) / len(xs)", "+     return sum(xs) / max(len(xs), 1)"]);
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(hands.calls).toEqual([["apply", "main.py", "    return sum(xs) / len(xs)", "    return sum(xs) / max(len(xs), 1)"]]);
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(h.statusOf(pocket.card)).toBe("Applied. Ctrl+Z in the editor takes it back.");
    expect(hands.choices).toEqual(["applied"]);
  })}
{/snippet}

{#snippet dismissedChangesNothing(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.EDIT} hands={hands.hands} recordChoice={hands.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    h.press(pocket.card, "proposal-dismiss");
    await h.settle();
    expect(hands.calls).toEqual([]);
    expect(h.stateOf(pocket.card)).toBe("dismissed");
    expect(pocket.card.querySelector('[data-region="proposal-apply"]')).toBe(null);
    expect(hands.choices).toEqual(["dismissed"]);
  })}
{/snippet}

{#snippet saysWhyItWasNotApplied(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder({ ok: false, why: "those lines have changed since" })}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.EDIT} hands={hands.hands} recordChoice={hands.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(h.stateOf(pocket.card)).toBe("failed");
    expect(h.statusOf(pocket.card)).toBe("Not applied: those lines have changed since");
    expect(hands.choices).toEqual([]);
  })}
{/snippet}

{#snippet refusedOffersNothing(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.REFUSED_EDIT} hands={hands.hands} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("refused");
    expect(pocket.card.querySelector('[data-region="proposal-apply"]')).toBe(null);
    expect(pocket.card.textContent).toContain("this workspace is read-only");
  })}
{/snippet}

{#snippet aFileIsCreatedWhenPressed(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.CREATE} hands={hands.hands} />
  </div>
  {test(async ({ expect }) => {
    expect(h.diffOf(pocket.card)).toEqual(["+ import main", "+ ", "+ assert main.average([2]) == 2"]);
    h.press(pocket.card, "proposal-apply");
    await h.settle();
    expect(hands.calls).toEqual([["create", "tests/test_main.py", "import main\n\nassert main.average([2]) == 2\n"]]);
    expect(h.statusOf(pocket.card)).toBe("Created tests/test_main.py.");
  })}
{/snippet}

{#snippet madeAtOnceOffersNothing(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.EDIT_MADE_AT_ONCE} hands={hands.hands} />
  </div>
  {test(async ({ expect }) => {
    expect(hands.calls).toEqual([]);
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(pocket.card.querySelector('[data-region="proposal-apply"]')).toBe(null);
    expect(h.statusOf(pocket.card)).toBe("Applied without asking, as you allow. Ctrl+Z in the editor takes it back.");
  })}
{/snippet}

<!--
  Read back after a reload, a card is as the student left it: applied or
  dismissed, with no buttons. Ctrl+Z is not offered, since the editor's undo
  history went with the page.
-->
{#snippet appliedBeforeStaysApplied(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.APPLIED_EDIT} hands={hands.hands} recordChoice={hands.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Applied.");
    expect([hands.calls, hands.choices]).toEqual([[], []]);
  })}
{/snippet}

{#snippet dismissedBeforeStaysDismissed(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.DISMISSED_EDIT} hands={hands.hands} recordChoice={hands.recordChoice} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("dismissed");
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Dismissed.");
  })}
{/snippet}

{#snippet createdBeforeSaysSo(
  ProposedChange: typeof Self,
  pocket: { card: HTMLElement },
  h: typeof harness,
  test: Test,
)}
  {@const hands = h.makeRecorder()}
  <div bind:this={pocket.card}>
    <ProposedChange part={h.CREATED_FILE} hands={hands.hands} />
  </div>
  {test(async ({ expect }) => {
    expect(h.stateOf(pocket.card)).toBe("applied");
    expect(h.offers(pocket.card)).toBe(false);
    expect(h.statusOf(pocket.card)).toBe("Created tests/test_main.py.");
  })}
{/snippet}
