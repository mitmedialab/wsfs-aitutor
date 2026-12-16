<!--
  @component
  A `.reading` file, open: the reading's text with its exercises answered in
  place. A view of the file's TEXT, through `JsonDocument` with the reading's
  format (`format.ts`): answering writes only that exercise's `answer` (and
  `checked`), so a student's copy differs from the starter file by a line
  per exercise, and the tutor reads the reading and the answers together.
-->
<script lang="ts">
  import type { EditorProps } from "../documents/views";
  import { onDestroy, onMount, untrack } from "svelte";
  import { JsonDocument } from "../json/document";
  import { documents, pictureOf, readThenEdit, type DocumentHandle } from "../documents/registry.svelte";
  import { READING, chosen, describe, isExercise, letter, right, type Block, type Reading } from "./format";

  let { entry, path, text, readonly = false, wrote }: EditorProps = $props();

  const doc = new JsonDocument(untrack(() => text), READING, {
    readonly: untrack(() => readonly),
    wrote: () => wrote?.(),
    schedule: (callback) => requestAnimationFrame(callback),
  });

  let reading = $state.raw<Reading>(doc.value);
  let root = $state<HTMLElement>();
  const unsubscribe = doc.subscribe(() => (reading = doc.value));

  const handle: DocumentHandle = readThenEdit({
    entry: untrack(() => entry),
    path: untrack(() => path),
    format: "reading",
    text: () => text.toString(),
    describe: () => describe(doc.value),
    picture: () => pictureOf(root),
    edit: (edits, seen) => doc.edit(edits, "tutor", seen),
  });

  onMount(() => documents.opened(handle));
  onDestroy(() => {
    documents.closed(handle.entry, handle);
    unsubscribe();
    doc.destroy();
  });

  const at = (id: string) => doc.value.blocks.findIndex((block) => block.id === id);

  const answer = (block: Block, value: string) => {
    const index = at(block.id);
    if (index < 0) return;
    doc.edit([
      { op: "set", path: ["blocks", index, "answer"], value },
      ...(block.checked ? [{ op: "set" as const, path: ["blocks", index, "checked"], value: false }] : []),
    ]);
  };

  const pick = (block: Block, option: number) => {
    if (block.kind === "choice") return answer(block, letter(option));
    const picked = chosen(block.answer);
    const one = letter(option);
    if (picked.has(one)) picked.delete(one);
    else picked.add(one);
    answer(block, [...picked].sort().join(","));
  };

  const check = (block: Block) => {
    const index = at(block.id);
    if (index >= 0) doc.edit([{ op: "set", path: ["blocks", index, "checked"], value: true }]);
  };

  const escape = (s: string) =>
    s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const inline = (s: string) => escape(s).replace(/`([^`]+)`/g, "<code>$1</code>");

  /** A text block's few marks: `## ` headings, `- ` bullets, ``` fences; the rest paragraphs. Everything escaped. */
  const rendered = (source: string) => {
    const out: string[] = [];
    let list: string[] = [];
    let fence: string[] | null = null;
    const flush = () => {
      if (list.length) out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
      list = [];
    };
    for (const line of source.split("\n")) {
      if (line.trim().startsWith("```")) {
        if (fence) {
          out.push(`<pre><code>${escape(fence.join("\n"))}</code></pre>`);
          fence = null;
        } else {
          flush();
          fence = [];
        }
      } else if (fence) fence.push(line);
      else if (line.startsWith("## ")) {
        flush();
        out.push(`<h3>${inline(line.slice(3))}</h3>`);
      } else if (line.startsWith("- ")) list.push(line.slice(2));
      else if (line.trim() === "") flush();
      else {
        flush();
        out.push(`<p>${inline(line)}</p>`);
      }
    }
    flush();
    if (fence) out.push(`<pre><code>${escape(fence.join("\n"))}</code></pre>`);
    return out.join("");
  };

  const LABEL: Record<string, string> = {
    choice: "Multiple choice",
    multi: "Select all that apply",
    short: "Short answer",
    code: "Code",
  };
  const exercises = $derived(reading.blocks.filter(isExercise));
  const done = $derived(exercises.filter((block) => block.checked).length);
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="reading"
  data-region="reading"
  bind:this={root}
  onpointerdown={() => documents.touched(entry)}
  onfocusin={() => documents.touched(entry)}
>
  <header>
    <h2>{reading.title || "Reading"}</h2>
    <div class="progress" data-region="reading-progress">
      <span class="track"><span class="fill" style:width="{exercises.length ? (100 * done) / exercises.length : 0}%"></span></span>
      {done} of {exercises.length} exercises checked
    </div>
  </header>

  {#each reading.blocks as block (block.id)}
    {#if block.kind === "text"}
      <section class="prose">{@html rendered(block.text)}</section>
    {:else}
      <section class="exercise" data-region="exercise" data-id={block.id} data-checked={block.checked}>
        <div class="tag">Exercise {block.id} · {LABEL[block.kind]}</div>
        <div class="prompt prose">{@html rendered(block.prompt)}</div>

        {#if block.kind === "choice" || block.kind === "multi"}
          <div class="options">
            {#each block.options as option, index (index)}
              {@const on = chosen(block.answer).has(letter(index))}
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
            value={block.answer}
            disabled={readonly}
            spellcheck={block.kind !== "code"}
            oninput={(event) => answer(block, event.currentTarget.value)}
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
            {#if block.kind === "choice" || block.kind === "multi"}
              <span class="verdict" class:ok={right(block)} data-region="verdict">
                {right(block) ? "Right!" : "Not quite: see the notes beside your picks."}
              </span>
            {:else if block.expected}
              <span class="verdict" data-region="verdict">Compare: <code>{block.expected}</code></span>
            {:else}
              <span class="verdict" data-region="verdict">Saved. Ask the tutor if you'd like feedback.</span>
            {/if}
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
  .verdict {
    font-size: 13px;
    color: #c0392b;
  }
  .verdict.ok {
    color: #2f7d4f;
    font-weight: 600;
  }
</style>
