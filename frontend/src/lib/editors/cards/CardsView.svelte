<!--
  @component
  A `.cards` file, open: a flashcard deck, made card by card and studied.

  A view of the file's TEXT -- the shared `Y.Text` its room holds and
  Monaco edits -- read and written through `JsonDocument` (`lib/json/
  document.ts`) with the deck's format (`format.ts`). A keystroke in a
  card is that keystroke in the file, so two people typing on one card
  both keep what they typed; grading a card sets its numbers, and if two
  people grade one card at once, one grade wins whole.

  Studying is retrieval practice: the front, a place to write what you
  think the answer is BEFORE you look, then the back beside your attempt,
  and you say whether you had it. Leitner's boxes: a card you had moves up
  a box, a card you did not goes back to the first, and the lowest boxes
  come round first. Your attempt is yours alone -- it is not written to
  the file -- but the boxes are: the tutor reads the same file.
-->
<script lang="ts">
  import type { EditorProps } from "../../documents/views";
  import { untrack } from "svelte";
  import Up from "@lucide/svelte/icons/arrow-up";
  import Down from "@lucide/svelte/icons/arrow-down";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Plus from "@lucide/svelte/icons/plus";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Cap from "@lucide/svelte/icons/graduation-cap";
  import Eye from "@lucide/svelte/icons/eye";
  import Bulb from "@lucide/svelte/icons/lightbulb";
  import Check from "@lucide/svelte/icons/check";
  import Again from "@lucide/svelte/icons/rotate-ccw";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import { Button } from "../../components/ui/button";
  import { OpenDocument } from "../../documents/open-document.svelte";
  import TextProblem from "../../documents/TextProblem.svelte";
  import UndoTutor from "../../documents/UndoTutor.svelte";
  import { BOXES, DECK, boxes, describe, newCard, nextCard, type Card } from "./format";

  const props: EditorProps = $props();
  const view = new OpenDocument(() => props, DECK, { name: "cards", describe, fits: true });
  const { doc, fields, readonly } = view;
  const deck = $derived(view.value);

  let mode = $state<"edit" | "study">("edit");

  const add = (after: number) => {
    const card = newCard();
    if (doc.edit([{ op: "insert", path: ["cards"], index: after + 1, value: card }]).ok)
      requestAnimationFrame(() => fields.focus(["cards", card.id, "front"]));
  };
  const remove = (id: string) => {
    const index = doc.placeOf("cards", id);
    if (index !== undefined) doc.edit([{ op: "remove", path: ["cards", index] }]);
  };
  const move = (id: string, by: -1 | 1) => {
    const index = doc.placeOf("cards", id);
    if (index !== undefined) doc.edit([{ op: "move", path: ["cards"], from: index, to: index + by }]);
  };

  // ── study ──────────────────────────────────────────────────────────────────
  let current = $state<string>();
  let attempt = $state("");
  let flipped = $state(false);
  let hintShown = $state(false);
  let session = $state({ hits: 0, misses: 0 });
  const studiedCard = $derived(deck.cards.find((card) => card.id === current));

  const showNextCard = (after?: string) => {
    current = nextCard(deck, after)?.id;
    attempt = "";
    flipped = false;
    hintShown = false;
  };

  const study = () => {
    mode = "study";
    session = { hits: 0, misses: 0 };
    showNextCard();
  };

  // A card deleted while it is being studied: on to the next.
  $effect(() => {
    if (mode === "study" && current !== undefined && studiedCard === undefined) untrack(() => showNextCard());
    if (mode === "study" && current === undefined && deck.cards.length > 0) untrack(() => showNextCard());
  });

  const grade = (correct: boolean) => {
    const card = studiedCard;
    if (!card) return;
    const index = doc.placeOf("cards", card.id);
    if (index === undefined) return showNextCard();
    doc.edit([
      { op: "set", path: ["cards", index, "box"], value: correct ? Math.min(BOXES, card.box + 1) : 1 },
      { op: "set", path: ["cards", index, "seen"], value: card.seen + 1 },
      ...(correct ? [] : [{ op: "set" as const, path: ["cards", index, "missed"], value: card.missed + 1 }]),
    ]);
    session = correct ? { ...session, hits: session.hits + 1 } : { ...session, misses: session.misses + 1 };
    doc.flush();
    view.refresh();
    showNextCard(card.id);
  };

  const LABELS = ["Learning", "Getting there", "Shaky", "Solid", "Known"];
  const counts = $derived(boxes(deck));
  const ready = (card: Card) => card.front.trim() !== "" || card.back.trim() !== "";
</script>

{#snippet strip()}
  <div class="strip" data-region="boxes" title="Leitner boxes: a card you get moves up a box; one you miss goes back to the first.">
    {#each counts as count, index (index)}
      <div class="slot" data-box={index + 1} data-count={count}>
        <div class="bar" style:--fill={deck.cards.length ? count / deck.cards.length : 0}></div>
        <span class="label">{LABELS[index]}</span>
        <span class="n">{count}</span>
      </div>
    {/each}
  </div>
{/snippet}

<div class="deck" data-region="deck" use:view.root>
  <TextProblem {view} noun="deck" shows="The cards show" reveal={props.reveal} />

  <div class="head">
    <div class="modes" role="tablist">
      <Button
        size="xs"
        variant={mode === "edit" ? "secondary" : "ghost"}
        onclick={() => (mode = "edit")}
        aria-pressed={mode === "edit"}
        data-region="mode-edit"><Pencil /> Cards</Button
      >
      <Button
        size="xs"
        variant={mode === "study" ? "secondary" : "ghost"}
        onclick={study}
        aria-pressed={mode === "study"}
        disabled={!deck.cards.some(ready)}
        title={deck.cards.some(ready) ? "Test yourself on these cards" : "Write a card first"}
        data-region="mode-study"><Cap /> Study</Button
      >
    </div>
    <span class="grow"></span>
    <UndoTutor {view} />
  </div>

  {#if mode === "edit"}
    <div class="scroll">
      <input
        class="title"
        placeholder="Name this deck"
        readonly={readonly}
        use:fields.edit={["title"]}
        data-region="deck-title"
      />
      <textarea
        class="about"
        rows="1"
        placeholder="What is it for? (optional)"
        readonly={readonly}
        use:fields.edit={["about"]}
        data-region="deck-about"
      ></textarea>
      {@render strip()}

      {#if deck.cards.length === 0}
        <p class="empty">No cards yet. A good card asks one thing, and its answer fits in a sentence.</p>
      {/if}
      {#if !readonly}
        <div class="adder"><Button size="xs" variant="ghost" onclick={() => add(-1)} data-region="add-card"><Plus /> Card</Button></div>
      {/if}
      {#each deck.cards as card, index (card.id)}
        <section class="card" data-region="card" data-card={card.id} data-index={index} data-box={card.box}>
          <div class="bar">
            <span class="number">{index + 1}</span>
            <span class="pill" title="Which box it is in">{LABELS[card.box - 1]}</span>
            {#if card.by === "tutor"}
              <span class="pill tutor" data-region="tutor-badge" title="The tutor made this card"><Sparkles class="size-3" /> tutor</span>
            {/if}
            <span class="grow"></span>
            {#if !readonly}
              <Button size="icon-xs" variant="ghost" title="Move up" disabled={index === 0} onclick={() => move(card.id, -1)} data-region="card-up"><Up /></Button>
              <Button size="icon-xs" variant="ghost" title="Move down" disabled={index === deck.cards.length - 1} onclick={() => move(card.id, 1)} data-region="card-down"
                ><Down /></Button
              >
              <Button size="icon-xs" variant="ghost" title="Delete this card" onclick={() => remove(card.id)} data-region="card-delete"><Trash /></Button>
            {/if}
          </div>
          <label class="side">
            <span>Front</span>
            <textarea
              rows="1"
              placeholder="A question, a term, a prompt"
              readonly={readonly}
              use:fields.edit={["cards", card.id, "front"]}
              data-region="card-front"
            ></textarea>
          </label>
          <label class="side">
            <span>Back</span>
            <textarea
              rows="1"
              placeholder="The answer, in your own words"
              readonly={readonly}
              use:fields.edit={["cards", card.id, "back"]}
              data-region="card-back"
            ></textarea>
          </label>
          <label class="side hint">
            <span>Hint</span>
            <textarea
              rows="1"
              placeholder="A nudge, not the answer (optional)"
              readonly={readonly}
              use:fields.edit={["cards", card.id, "hint"]}
              data-region="card-hint"
            ></textarea>
          </label>
        </section>
        {#if !readonly}
          <div class="adder"><Button size="xs" variant="ghost" onclick={() => add(index)} data-region="add-card"><Plus /> Card</Button></div>
        {/if}
      {/each}
    </div>
  {:else}
    <div class="scroll study" data-region="study">
      {@render strip()}
      <p class="tally" data-region="study-tally">This round: {session.hits} got, {session.misses} not yet</p>
      {#if studiedCard}
        <div class="face" data-region="study-card" data-card={studiedCard.id}>
          <div class="front" data-region="study-front">{studiedCard.front || "(no front)"}</div>
          {#if studiedCard.hint}
            {#if hintShown}
              <p class="hint-shown" data-region="study-hint-text"><Bulb class="inline size-3.5" /> {studiedCard.hint}</p>
            {:else if !flipped}
              <Button size="xs" variant="ghost" onclick={() => (hintShown = true)} data-region="study-hint"><Bulb /> A hint</Button>
            {/if}
          {/if}
          {#if !flipped}
            <label class="attempt">
              <span>What do you think it is? Write it before you look -- trying to remember is what makes it stick.</span>
              <textarea rows="2" bind:value={attempt} placeholder="Your answer (only you see this)" data-region="study-attempt"></textarea>
            </label>
            <Button size="sm" onclick={() => (flipped = true)} data-region="study-flip"><Eye /> Show the answer</Button>
          {:else}
            <div class="compare">
              {#if attempt.trim()}
                <div>
                  <span class="caption">You wrote</span>
                  <p class="yours" data-region="study-yours">{attempt}</p>
                </div>
              {/if}
              <div>
                <span class="caption">The card says</span>
                <p class="back" data-region="study-back">{studiedCard.back || "(no back)"}</p>
              </div>
            </div>
            <p class="ask">Did you have it?</p>
            <div class="grades">
              <Button size="sm" variant="outline" onclick={() => grade(false)} disabled={readonly} data-region="study-missed"><Again /> Not yet</Button>
              <Button size="sm" onclick={() => grade(true)} disabled={readonly} data-region="study-got"><Check /> Got it</Button>
            </div>
          {/if}
        </div>
      {:else}
        <p class="empty">Nothing to study yet: write a card first.</p>
      {/if}
    </div>
  {/if}
</div>

<style>
  .deck {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    width: 100%;
  }
  .head {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.375rem 0.75rem;
    border-bottom: 1px solid var(--color-border, #e5e7eb);
  }
  .modes {
    display: flex;
    gap: 0.125rem;
  }
  .grow {
    flex: 1;
  }
  .scroll {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 0.75rem 0.75rem 2rem;
  }
  .title {
    width: 100%;
    font-size: 1.125rem;
    font-weight: 600;
    background: transparent;
    border: none;
    border-bottom: 1px solid transparent;
    padding: 0.125rem 0;
    color: inherit;
  }
  .title:focus {
    outline: none;
    border-bottom-color: var(--color-primary, #2563eb);
  }
  .about {
    width: 100%;
    resize: none;
    overflow: hidden;
    background: transparent;
    border: none;
    font-size: 0.8125rem;
    color: var(--color-muted-foreground, #6b7280);
    padding: 0;
    margin-bottom: 0.5rem;
  }
  .about:focus {
    outline: none;
  }
  .strip {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    gap: 0.25rem;
    margin: 0.25rem 0 0.5rem;
  }
  .slot {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    padding: 0.25rem 0.125rem 0.125rem;
    overflow: hidden;
    font-size: 0.6875rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .slot .bar {
    position: absolute;
    inset: auto 0 0 0;
    height: calc(var(--fill) * 100%);
    background: color-mix(in oklab, var(--color-primary, #2563eb) 14%, transparent);
  }
  .slot .label,
  .slot .n {
    position: relative;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
  .slot .n {
    font-weight: 600;
    font-size: 0.8125rem;
    color: var(--color-foreground, inherit);
  }
  .card {
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.375rem;
    padding: 0.25rem 0.5rem 0.5rem;
    margin: 0.125rem 0;
    background: var(--color-card, transparent);
  }
  .card:focus-within {
    border-color: var(--color-primary, #2563eb);
  }
  .card .bar {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .number {
    font-family: ui-monospace, monospace;
    min-width: 1.25rem;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.2rem;
    font-size: 0.6875rem;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 999px;
    padding: 0 0.4rem;
  }
  .pill.tutor {
    color: var(--color-violet-700, #6d28d9);
    border-color: color-mix(in oklab, var(--color-violet-500, #8b5cf6) 40%, transparent);
  }
  .side {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    margin-top: 0.25rem;
  }
  .side > span {
    width: 2.75rem;
    flex-shrink: 0;
    padding-top: 0.375rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .side textarea,
  .attempt textarea {
    flex: 1;
    min-width: 0;
    width: 100%;
    resize: none;
    overflow: hidden;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.25rem;
    padding: 0.375rem 0.5rem;
    font-size: 0.875rem;
    line-height: 1.4;
    background: var(--color-muted, #f9fafb);
    color: inherit;
  }
  .side.hint textarea {
    font-size: 0.8125rem;
    background: transparent;
  }
  .adder {
    display: flex;
    justify-content: center;
    opacity: 0.35;
    height: 1.5rem;
  }
  .adder:hover,
  .adder:focus-within {
    opacity: 1;
  }
  .empty {
    font-size: 0.8125rem;
    color: var(--color-muted-foreground, #6b7280);
    padding: 0.5rem 0;
  }
  .study .tally {
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
    margin-bottom: 0.5rem;
  }
  .face {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    border: 1px solid var(--color-border, #e5e7eb);
    border-radius: 0.5rem;
    padding: 1rem;
    max-width: 40rem;
    margin: 0 auto;
    background: var(--color-card, transparent);
  }
  .face .front {
    font-size: 1.125rem;
    font-weight: 500;
    white-space: pre-wrap;
  }
  .hint-shown {
    font-size: 0.8125rem;
    color: var(--color-amber-700, #b45309);
    white-space: pre-wrap;
  }
  .attempt {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--color-muted-foreground, #6b7280);
  }
  .compare {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 0.75rem;
  }
  .caption {
    font-size: 0.6875rem;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--color-muted-foreground, #6b7280);
  }
  .yours,
  .back {
    white-space: pre-wrap;
    font-size: 0.9375rem;
    margin-top: 0.125rem;
  }
  .yours {
    color: var(--color-muted-foreground, #6b7280);
  }
  .ask {
    font-size: 0.8125rem;
  }
  .grades {
    display: flex;
    gap: 0.5rem;
  }
</style>
