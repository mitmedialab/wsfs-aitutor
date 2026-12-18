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
  import type * as Y from "yjs";
  import type { EditorProps } from "../../documents/views";
  import { holdFocus } from "../../documents/focus";
  import { onDestroy, onMount, untrack } from "svelte";
  import Up from "@lucide/svelte/icons/arrow-up";
  import Down from "@lucide/svelte/icons/arrow-down";
  import Trash from "@lucide/svelte/icons/trash-2";
  import Plus from "@lucide/svelte/icons/plus";
  import Alert from "@lucide/svelte/icons/triangle-alert";
  import Pencil from "@lucide/svelte/icons/pencil";
  import Cap from "@lucide/svelte/icons/graduation-cap";
  import Eye from "@lucide/svelte/icons/eye";
  import Bulb from "@lucide/svelte/icons/lightbulb";
  import Check from "@lucide/svelte/icons/check";
  import Again from "@lucide/svelte/icons/rotate-ccw";
  import Undo from "@lucide/svelte/icons/undo-2";
  import Sparkles from "@lucide/svelte/icons/sparkles";
  import { Button } from "../../components/ui/button";
  import { characterEdit } from "../../json/compile";
  import { JsonDocument } from "../../json/document";
  import { valueOf } from "../../json/parse";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../../documents/registry.svelte";
  import { BOXES, DECK, boxes, describe, newCard, nextCard, type Card, type Deck } from "./format";

  /** What every document editor is given: see `EditorProps`. */
  type Props = EditorProps;

  let { entry, path, text, readonly = false, reportWrite, reveal }: Props = $props();

  // Once: the panel mounts a new view for a new room (`{#key}`), and readonly does not change under one.
  const doc = new JsonDocument(untrack(() => text), DECK, {
    readonly: untrack(() => readonly),
    onWrite: () => reportWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let deck = $state.raw<Deck>(doc.value);
  let problems = $state.raw(doc.problems);
  let notDeck = $state(false);
  let canUndoTutor = $state(false);
  let mode = $state<"edit" | "study">("edit");
  let root = $state<HTMLElement>();

  type Field = "front" | "back" | "hint";
  /** Each text box, so what somebody else typed is in it before the next keystroke here. */
  const areas = new Map<string, HTMLTextAreaElement | HTMLInputElement>();
  const key = (id: string, field: Field) => `${id}:${field}`;

  const fit = (area: HTMLTextAreaElement | HTMLInputElement) => {
    if (!(area instanceof HTMLTextAreaElement)) return;
    // Hidden -- a tab in the background -- it measures nothing: fitted again when it shows (`refit`).
    if (area.offsetParent === null) return;
    area.style.height = "auto";
    area.style.height = `${area.scrollHeight + 2}px`;
  };

  /**
   * Every text area fitted again when the view changes size -- which is
   * when it comes back from being a hidden tab, where what somebody else
   * typed meanwhile was fitted to nothing and left a sliver.
   */
  const refit = () => {
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => root?.querySelectorAll("textarea").forEach((area) => fit(area)));
    observer.observe(root);
    return () => observer.disconnect();
  };

  /**
   * Put what the text now says into a box AT ONCE, keeping the caret where
   * it was relative to the text around it -- as the notebook does, and for
   * the same reason: a keystroke is written as the difference between the
   * box and the file, and a box behind the file would write somebody else's
   * typing away.
   */
  /**
   * What each box showed before its latest keystroke: the keystroke is made
   * on what the file says now (`JsonDocument.type`'s `base`), so a box that
   * was behind the file deletes none of what it had not shown yet.
   */
  const shownValues = new WeakMap<HTMLTextAreaElement | HTMLInputElement, string>();

  const sync = (area: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    shownValues.set(area, value);
    if (area.value === value) return;
    const change = characterEdit(0, area.value, value);
    const mapOffset = (at: number) =>
      at <= change.offset
        ? at
        : at >= change.offset + change.length
          ? at + change.content.length - change.length
          : change.offset + change.content.length;
    const focused = document.activeElement === area;
    const [start, stop] = [area.selectionStart ?? 0, area.selectionEnd ?? 0];
    area.value = value;
    if (focused) area.setSelectionRange(mapOffset(start), mapOffset(stop));
    fit(area);
  };

  const syncAll = (from: Deck = deck) => {
    for (const card of from.cards)
      for (const field of ["front", "back", "hint"] as const) {
        const area = areas.get(key(card.id, field));
        if (area) sync(area, card[field]);
      }
    const title = areas.get(key("", "front"));
    if (title) sync(title, from.title);
    const about = areas.get(key("", "back"));
    if (about) sync(about, from.about);
  };

  /**
   * SOMEBODY ELSE'S CHANGE GOES INTO THE BOXES AT ONCE, not on the next
   * frame: a keystroke is written as the difference between its box and the
   * file, and a keystroke landing between somebody's change and the frame
   * that shows it would write their change away -- two people typing on one
   * card lost a character that way. Read straight from the text; only when
   * it reads cleanly, since a deck mid-repair says nothing reliable.
   */
  const onChange = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === doc.structuredEditor.origin) return;
    const projection = doc.projection;
    if (projection.root === undefined || projection.problems.length > 0) return;
    syncAll(DECK.read(valueOf(projection.root)));
  };
  untrack(() => text).observe(onChange);

  const unsubscribe = doc.subscribe(() => {
    deck = doc.value;
    canUndoTutor = doc.canUndoTutor;
    syncAll();
  });
  // Problems change with no change in what the deck says (the last good one is still shown): read them on every change.
  const unwatch = doc.structuredEditor.subscribe((state) => {
    problems = doc.problems;
    notDeck = state.projection.root !== undefined && state.projection.root.kind !== "object";
    canUndoTutor = doc.canUndoTutor;
  });

  const handle: DocumentHandle = readThenEdit({
    entry: untrack(() => entry),
    path: untrack(() => path),
    format: "cards",
    text: () => text.toString(),
    describe: () => describe(doc.value),
    picture: () => pictureOf(root),
    edit: (edits, lastRead) => doc.edit(edits, "tutor", lastRead),
  });

  onMount(() => {
    if (!readonly && text.toString().trim() === "") doc.begin();
    documents.register(handle);
    const releaseFocus = root ? holdFocus(root) : undefined;
    const stopRefit = refit();
    return () => {
      releaseFocus?.();
      stopRefit?.();
    };
  });
  onDestroy(() => {
    text.unobserve(onChange);
    documents.unregister(handle.entry, handle);
    unsubscribe();
    unwatch();
    doc.destroy();
  });

  /** A box: filled once, then kept in step by `sync` and written from by `writeInput`. */
  const box = (node: HTMLTextAreaElement | HTMLInputElement, args: { id: string; field: Field; value: string }) => {
    node.value = args.value;
    shownValues.set(node, args.value);
    const name = key(args.id, args.field);
    node.dataset.focusKey = name;
    areas.set(name, node);
    requestAnimationFrame(() => fit(node));
    return {
      destroy: () => {
        if (areas.get(name) === node) areas.delete(name);
      },
    };
  };

  /** Where a card is in the file's text right now -- not as of the last frame. */
  const indexNow = (id: string) =>
    doc.node(["cards"])?.children.findIndex((item) => item.children.find((child) => child.key?.name === "id")?.value === id) ?? -1;

  const writeInput = (id: string, field: Field, node: HTMLTextAreaElement | HTMLInputElement) => {
    const path = id === "" ? [field === "front" ? "title" : "about"] : ["cards", indexNow(id), field];
    const ok = (id === "" || path[1] !== -1) && doc.type(path, node.value, shownValues.get(node)).ok;
    // What the box shows is what the next keystroke is made on; the rest of the file comes in as it is read.
    if (ok) shownValues.set(node, node.value);
    else {
      // Held, or gone: what the file says goes back in.
      const now = doc.value;
      const card = now.cards.find((one) => one.id === id);
      sync(node, id === "" ? (field === "front" ? now.title : now.about) : (card?.[field] ?? node.value));
    }
    fit(node);
  };

  const add = (after: number) => {
    const card = newCard();
    if (doc.edit([{ op: "insert", path: ["cards"], index: after + 1, value: card }]).ok)
      requestAnimationFrame(() => areas.get(key(card.id, "front"))?.focus());
  };
  const remove = (id: string) => {
    const index = indexNow(id);
    if (index >= 0) doc.edit([{ op: "remove", path: ["cards", index] }]);
  };
  const move = (id: string, by: -1 | 1) => {
    const index = indexNow(id);
    if (index >= 0) doc.edit([{ op: "move", path: ["cards"], from: index, to: index + by }]);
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
    const index = indexNow(card.id);
    if (index < 0) return showNextCard();
    doc.edit([
      { op: "set", path: ["cards", index, "box"], value: correct ? Math.min(BOXES, card.box + 1) : 1 },
      { op: "set", path: ["cards", index, "seen"], value: card.seen + 1 },
      ...(correct ? [] : [{ op: "set" as const, path: ["cards", index, "missed"], value: card.missed + 1 }]),
    ]);
    session = correct ? { ...session, hits: session.hits + 1 } : { ...session, misses: session.misses + 1 };
    doc.flush();
    deck = doc.value;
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

<!-- Touching the deck only tells the tutor which document is in front: not an interaction of its own. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="deck"
  data-region="deck"
  bind:this={root}
  onpointerdown={() => documents.markActive(entry)}
  onfocusin={() => documents.markActive(entry)}
>
  {#if notDeck || problems.length > 0}
    <button
      type="button"
      class="notice flex w-full items-start gap-2 border-b px-3 py-1.5 text-left text-xs"
      data-region="deck-problem"
      title="Show it in the text"
      onclick={() => problems[0] && reveal?.(problems[0].offset)}
    >
      <Alert class="mt-0.5 size-3.5 shrink-0" />
      <span>
        {#if notDeck}
          This file's text is not a deck right now. The cards show how they last were.
        {:else}
          The file's text has a problem on line {problems[0].line}: {problems[0].message}. The cards show how they last
          were until it is fixed.
        {/if}
      </span>
    </button>
  {/if}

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
    {#if canUndoTutor && !readonly}
      <Button size="xs" variant="ghost" onclick={() => doc.undoTutor()} data-region="undo-tutor" title="Take back the tutor's last change to this deck">
        <Undo /> Undo the tutor's change
      </Button>
    {/if}
  </div>

  {#if mode === "edit"}
    <div class="scroll">
      <input
        class="title"
        placeholder="Name this deck"
        readonly={readonly}
        use:box={{ id: "", field: "front", value: deck.title }}
        oninput={(event) => writeInput("", "front", event.currentTarget)}
        data-region="deck-title"
      />
      <textarea
        class="about"
        rows="1"
        placeholder="What is it for? (optional)"
        readonly={readonly}
        use:box={{ id: "", field: "back", value: deck.about }}
        oninput={(event) => writeInput("", "back", event.currentTarget)}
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
              use:box={{ id: card.id, field: "front", value: card.front }}
              oninput={(event) => writeInput(card.id, "front", event.currentTarget)}
              data-region="card-front"
            ></textarea>
          </label>
          <label class="side">
            <span>Back</span>
            <textarea
              rows="1"
              placeholder="The answer, in your own words"
              readonly={readonly}
              use:box={{ id: card.id, field: "back", value: card.back }}
              oninput={(event) => writeInput(card.id, "back", event.currentTarget)}
              data-region="card-back"
            ></textarea>
          </label>
          <label class="side hint">
            <span>Hint</span>
            <textarea
              rows="1"
              placeholder="A nudge, not the answer (optional)"
              readonly={readonly}
              use:box={{ id: card.id, field: "hint", value: card.hint }}
              oninput={(event) => writeInput(card.id, "hint", event.currentTarget)}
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
  .notice {
    color: var(--color-amber-700, #b45309);
    background: color-mix(in oklab, var(--color-amber-500, #f59e0b) 10%, transparent);
  }
</style>
