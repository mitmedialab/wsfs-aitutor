<!--
  @component
  A `.reading` file, open: the reading's text with its exercises answered in
  place. A view of the file's TEXT, through `JsonDocument` with the reading's
  format (`format.ts`): answering writes only that exercise's `answer` (and
  `checked`), so a student's copy differs from the starter file by a line
  per exercise, and the tutor reads the reading and the answers together.
-->
<script lang="ts">
  import type * as Y from "yjs";
  import type { EditorProps } from "../../documents/views";
  import { holdFocus } from "../../documents/focus";
  import { onDestroy, onMount, untrack } from "svelte";
  import { characterEdit } from "../../json/compile";
  import { JsonDocument } from "../../json/document";
  import { valueOf } from "../../json/parse";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../../documents/registry.svelte";
  import { READING, parseChoices, describe, isExercise, letter, tone, verdict, type Block, type Reading } from "./format";
  import { render } from "./render";
  import type Self from "./ReadingView.svelte";
  import type { Test } from "../../../../suede.sweater-vest/dsl.import.meta.vitest";
  import type * as harness from "./ReadingView.harness";

  let { entry, path, text, readonly = false, reportWrite }: EditorProps = $props();

  const doc = new JsonDocument(untrack(() => text), READING, {
    readonly: untrack(() => readonly),
    onWrite: () => reportWrite?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let reading = $state.raw<Reading>(doc.value);
  let problems = $state(doc.problems);
  let root = $state<HTMLElement>();

  /** The answer boxes (short and code), by exercise id. */
  const areas = new Map<string, HTMLTextAreaElement>();
  /**
   * What each box showed before its latest keystroke: the keystroke is made
   * on what the file says now (`JsonDocument.type`'s `base`), so a box that
   * was behind the file deletes none of what it had not shown yet. As the
   * deck's boxes do (`lib/editors/cards/CardsView.svelte`).
   */
  const shownAnswers = new WeakMap<HTMLTextAreaElement, string>();

  /** A box shows `value`, its caret kept where it was in what did not change. */
  const sync = (area: HTMLTextAreaElement, value: string) => {
    shownAnswers.set(area, value);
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
  };
  const syncAll = (from: Reading = reading) => {
    for (const block of from.blocks) {
      const area = areas.get(block.id);
      if (area) sync(area, block.answer);
    }
  };

  /**
   * SOMEBODY ELSE'S TYPING GOES INTO THE BOXES AT ONCE, not on the next frame:
   * a keystroke is written as the difference between its box and the file,
   * and one landing between their change and the frame that shows it would
   * write their change away. Read straight from the text, when it reads cleanly.
   */
  const onChange = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === doc.structuredEditor.origin) return;
    const projection = doc.projection;
    if (projection.root === undefined || projection.problems.length > 0) return;
    syncAll(READING.read(valueOf(projection.root)));
  };
  untrack(() => text).observe(onChange);

  const unsubscribe = doc.subscribe(() => {
    reading = doc.value;
    syncAll();
  });
  // Problems change with no change in what the reading says (the last good one is still shown).
  const unwatch = doc.structuredEditor.subscribe(() => (problems = doc.problems));

  const handle: DocumentHandle = readThenEdit({
    entry: untrack(() => entry),
    path: untrack(() => path),
    format: "reading",
    text: () => text.toString(),
    describe: () => describe(doc.value),
    picture: () => pictureOf(root),
    edit: (edits, lastRead) => doc.edit(edits, "tutor", lastRead),
  });

  onMount(() => {
    // A new, empty file becomes an empty reading, for its author to write in the file's text.
    if (!readonly && text.toString().trim() === "") doc.begin();
    documents.register(handle);
    return root ? holdFocus(root) : undefined;
  });
  onDestroy(() => {
    untrack(() => text).unobserve(onChange);
    documents.unregister(handle.entry, handle);
    unsubscribe();
    unwatch();
    doc.destroy();
  });

  /** Where an exercise is in the file's text right now -- not as of the last frame. */
  const indexNow = (id: string) =>
    doc.node(["blocks"])?.children.findIndex((item) => item.children.find((child) => child.key?.name === "id")?.value === id) ?? -1;

  /** Changing an answer un-checks it: Check is pressed for the answer it was pressed on. */
  const uncheck = (block: Block, index: number) =>
    block.checked ? [{ op: "set" as const, path: ["blocks", index, "checked"], value: false }] : [];

  const pick = (block: Block, option: number) => {
    const index = indexNow(block.id);
    if (index < 0) return;
    const choices = parseChoices(block.answer);
    const one = letter(option);
    let answer: string;
    if (block.kind === "choice") answer = one;
    else {
      if (choices.has(one)) choices.delete(one);
      else choices.add(one);
      answer = [...choices].sort().join(",");
    }
    doc.edit([{ op: "set", path: ["blocks", index, "answer"], value: answer }, ...uncheck(block, index)]);
  };

  /** A keystroke in a short or code answer: only the characters that changed are written. */
  const writeInput = (block: Block, area: HTMLTextAreaElement) => {
    const index = indexNow(block.id);
    const ok = index >= 0 && doc.type(["blocks", index, "answer"], area.value, shownAnswers.get(area)).ok;
    if (ok) {
      shownAnswers.set(area, area.value);
      if (block.checked) doc.edit(uncheck(block, index));
    } else sync(area, doc.value.blocks.find((one) => one.id === block.id)?.answer ?? area.value);
  };

  /** An answer box: filled once, then kept in step by `sync` and written from by `writeInput`. */
  const box = (node: HTMLTextAreaElement, id: string) => {
    const value = doc.value.blocks.find((one) => one.id === id)?.answer ?? "";
    node.value = value;
    shownAnswers.set(node, value);
    node.dataset.focusKey = `answer:${id}`;
    areas.set(id, node);
    return {
      destroy: () => {
        if (areas.get(id) === node) areas.delete(id);
      },
    };
  };

  const check = (block: Block) => {
    const index = indexNow(block.id);
    if (index >= 0) doc.edit([{ op: "set", path: ["blocks", index, "checked"], value: true }]);
  };

  const LABEL: Record<string, string> = {
    choice: "Multiple choice",
    multi: "Select all that apply",
    short: "Short answer",
    code: "Code",
  };
  const exercises = $derived(reading.blocks.filter(isExercise));
  const checkedCount = $derived(exercises.filter((block) => block.checked).length);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="reading"
  data-region="reading"
  bind:this={root}
  onpointerdown={() => documents.markActive(entry)}
  onfocusin={() => documents.markActive(entry)}
>
  <header>
    <h2>{reading.title || "Reading"}</h2>
    <div class="progress" data-region="reading-progress">
      <span class="track"><span class="fill" style:width="{exercises.length ? (100 * checkedCount) / exercises.length : 0}%"></span></span>
      {checkedCount} of {exercises.length} exercises checked
    </div>
  </header>

  {#if problems.length > 0}
    <p class="problem" data-region="reading-problem">
      The file's text has a problem on line {problems[0].line}: {problems[0].message}. This is the reading as it last read cleanly.
    </p>
  {/if}

  {#if reading.blocks.length === 0}
    <div class="empty" data-region="reading-empty">
      <p>This reading has nothing in it yet.</p>
      {#if !readonly}
        <p>
          To write one, show the file's text with the <code>{"{ }"}</code> button above and fill in its
          <code>blocks</code>: the reading appears here as you type. <code>lib/editors/reading/README.md</code> says how.
        </p>
      {/if}
    </div>
  {/if}

  {#each reading.blocks as block (block.id)}
    {#if block.kind === "text"}
      <section class="prose">{@html render(block.text)}</section>
    {:else}
      <section class="exercise" data-region="exercise" data-id={block.id} data-checked={block.checked}>
        <div class="tag">Exercise {block.id} · {LABEL[block.kind]}</div>
        <div class="prompt prose">{@html render(block.prompt)}</div>

        {#if block.kind === "choice" || block.kind === "multi"}
          <div class="options">
            {#each block.options as option, index (index)}
              {@const on = parseChoices(block.answer).has(letter(index))}
              <label
                class="option"
                class:on
                class:good={block.checked && on && option.correct}
                class:bad={block.checked && on && !option.correct}
              >
                <input
                  type={block.kind === "choice" ? "radio" : "checkbox"}
                  name={`ex-${block.id}`}
                  checked={on}
                  disabled={readonly}
                  onchange={() => pick(block, index)}
                />
                <span class="letter">{letter(index)}</span>
                <span class="otext"><code>{option.text}</code></span>
                {#if block.checked && on && option.why}
                  <span class="why">{option.why}</span>
                {/if}
              </label>
            {/each}
          </div>
        {:else}
          <textarea
            class:code={block.kind === "code"}
            rows={block.kind === "code" ? 4 : 2}
            placeholder={block.kind === "code" ? "# your code" : "Your answer"}
            disabled={readonly}
            spellcheck={block.kind !== "code"}
            data-region="answer"
            use:box={block.id}
            oninput={(event) => writeInput(block, event.currentTarget)}
          ></textarea>
        {/if}

        <div class="foot">
          <button
            type="button"
            data-region="check"
            disabled={readonly || block.answer.trim() === ""}
            onclick={() => check(block)}>Check</button
          >
          {#if block.checked}
            <!-- Colored by `tone`: only a pick is right or wrong. -->
            <span class="verdict" data-region="verdict" data-tone={tone(block)}>
              {#if block.kind === "choice" || block.kind === "multi"}
                {verdict(block)}
              {:else if block.expected}
                Compare: <code>{block.expected}</code>
              {:else}
                Saved. Ask the tutor if you'd like feedback.
              {/if}
            </span>
          {/if}
        </div>
      </section>
    {/if}
  {/each}
</div>

<style>
  .reading {
    height: 100%;
    overflow: auto;
    padding: 20px clamp(16px, 4vw, 48px) 60px;
    font-size: 15px;
    line-height: 1.6;
    color: var(--foreground);
    background: var(--background);
  }
  header {
    position: sticky;
    top: -20px;
    background: var(--background);
    padding: 8px 0 12px;
    margin-bottom: 8px;
    border-bottom: 1px solid var(--border);
    z-index: 1;
  }
  h2 {
    font-size: 22px;
    font-weight: 700;
    margin: 0 0 6px;
  }
  .progress {
    display: flex;
    gap: 10px;
    align-items: center;
    font-size: 13px;
    color: var(--muted-foreground);
  }
  .track {
    width: 160px;
    height: 8px;
    background: var(--muted);
    border-radius: 4px;
    overflow: hidden;
  }
  .fill {
    display: block;
    height: 100%;
    background: #2f7d4f;
  }
  .prose :global(h3) {
    font-size: 17px;
    font-weight: 700;
    margin: 18px 0 4px;
  }
  .prose :global(p) {
    margin: 6px 0;
    max-width: 72ch;
  }
  .prose :global(ul) {
    margin: 6px 0 6px 20px;
    list-style: disc;
  }
  .prose :global(pre) {
    background: var(--muted);
    padding: 8px 12px;
    border-radius: 6px;
    overflow-x: auto;
  }
  .prose :global(code),
  code {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 13.5px;
  }
  .exercise {
    margin: 16px 0;
    padding: 14px 16px;
    border: 1px solid var(--border);
    border-left: 4px solid #3b6fd8;
    border-radius: 8px;
    background: color-mix(in srgb, #3b6fd8 5%, var(--background));
    max-width: 80ch;
  }
  .exercise[data-checked="true"] {
    border-left-color: #2f7d4f;
  }
  .tag {
    font-size: 12px;
    font-weight: 600;
    color: #3b6fd8;
  }
  .options {
    display: grid;
    gap: 4px;
    margin: 8px 0;
  }
  .option {
    display: grid;
    grid-template-columns: auto auto 1fr;
    gap: 4px 10px;
    align-items: center;
    padding: 6px 10px;
    border-radius: 6px;
    border: 1px solid transparent;
    cursor: pointer;
  }
  .option:hover {
    background: var(--muted);
  }
  .option.on {
    border-color: #3b6fd8;
  }
  .option.good {
    border-color: #2f7d4f;
    background: color-mix(in srgb, #2f7d4f 10%, transparent);
  }
  .option.bad {
    border-color: #c0392b;
    background: color-mix(in srgb, #c0392b 10%, transparent);
  }
  .letter {
    font-weight: 700;
    color: var(--muted-foreground);
  }
  .why {
    grid-column: 3;
    font-size: 13px;
    color: var(--muted-foreground);
  }
  textarea {
    width: 100%;
    margin: 8px 0;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--background);
    font: inherit;
  }
  textarea.code {
    font-family: ui-monospace, Menlo, monospace;
    font-size: 13.5px;
  }
  .foot {
    display: flex;
    gap: 12px;
    align-items: center;
    flex-wrap: wrap;
  }
  .foot button {
    padding: 4px 14px;
    border-radius: 6px;
    background: #3b6fd8;
    color: white;
    font-weight: 600;
    font-size: 13px;
  }
  .foot button:disabled {
    opacity: 0.4;
  }
  .problem {
    margin: 8px 0;
    padding: 8px 12px;
    border-radius: 6px;
    font-size: 13px;
    background: color-mix(in srgb, #c0392b 10%, transparent);
  }
  .empty {
    margin: 24px 0;
    color: var(--muted-foreground);
    max-width: 60ch;
  }
  .empty p {
    margin: 6px 0;
  }
  .verdict {
    font-size: 13px;
    color: var(--muted-foreground);
  }
  .verdict[data-tone="right"] {
    color: #2f7d4f;
    font-weight: 600;
  }
  .verdict[data-tone="wrong"] {
    color: #c0392b;
  }
</style>

<!--
  TESTS. What Check says under each exercise, and how it reads.

  WHAT WENT WRONG ONCE: every word under Check was drawn in the red of a
  wrong pick unless it was "Right!", so a short answer checked against what
  was expected -- "Compare: 10", having written 10 -- read as marked wrong.
  Short and code answers aren't graded: what Check says to them is neither
  right nor wrong. `saysHowEachReads` checks the tone each is given, under
  Vitest; `onlyAWrongPickIsRed` checks the colors the stylesheet gives them,
  which needs a real browser: under Vitest it is skipped, and
  `npm run report` runs it in Chromium.
-->
{#snippet saysHowEachReads(ReadingView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  <div bind:this={pocket.root}>
    <ReadingView entry="entry-1" path="lists.reading" text={h.textOf(h.CHECKED_READING)} />
  </div>
  {test(async ({ expect, waitFor }) => {
    await waitFor(() => expect(h.verdictOf(pocket.root, "k1")).not.toBe(null));
    expect(h.readVerdicts(pocket.root)).toEqual({
      c1: { text: "Right!", tone: "right" },
      m1: { text: "Not quite: see the note beside each red pick.", tone: "wrong" },
      s1: { text: "Compare: 2", tone: "neither" },
      k1: { text: "Compare: print(xs)", tone: "neither" },
    });
  })}
{/snippet}

{#snippet onlyAWrongPickIsRed(ReadingView: typeof Self, pocket: { root: HTMLElement }, h: typeof harness, test: Test)}
  <div bind:this={pocket.root}>
    <ReadingView entry="entry-1" path="lists.reading" text={h.textOf(h.CHECKED_READING)} />
  </div>
  {test(async ({ expect, waitFor, note, context }) => {
    h.needsRealLayout(context, "it reads the colors the stylesheet gives");
    await waitFor(() => expect(h.verdictOf(pocket.root, "k1")).not.toBe(null));
    const color = (id: string) => getComputedStyle(h.verdictOf(pocket.root, id)!).color;
    const wrong = color("m1");
    note(`wrong ${wrong}, right ${color("c1")}, short ${color("s1")}, code ${color("k1")}`);
    expect(wrong).toBe("rgb(192, 57, 43)");
    expect(color("c1")).not.toBe(wrong);
    expect(color("s1")).not.toBe(wrong);
    expect(color("k1")).not.toBe(wrong);
  })}
{/snippet}
