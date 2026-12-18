/**
 * What `ReadingView.svelte`'s test snippets are handed, as `h`. Imported by
 * the component as a type only, so it never reaches a build.
 */
import * as Y from "yjs";
import { layout } from "../../json/document";
import type { Json } from "../../json/parse";
import type { Reading } from "./format";
import { SAMPLE } from "./format.harness";

export { needsRealLayout } from "$lib/harness";

const answerAndCheck = (answers: Record<string, string>): Reading => ({
  ...SAMPLE,
  blocks: SAMPLE.blocks.map((block) =>
    block.id in answers ? { ...block, answer: answers[block.id], checked: true } : block,
  ),
});

/**
 * `SAMPLE` with every exercise answered and checked: the multiple choice
 * right, the select-all with a wrong pick, and the short answer and the code
 * as what was expected.
 */
export const CHECKED_READING = answerAndCheck({ c1: "b", m1: "a,b", s1: "2", k1: "print(xs)" });

/** A reading's text, laid out as a new file is, in a room of its own. */
export const textOf = (reading: Reading) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, `${layout(reading as unknown as Json)}\n`);
  return text;
};

/** What Check says under the exercise `id`. */
export const verdictOf = (root: HTMLElement, id: string) =>
  root.querySelector<HTMLElement>(`[data-region="exercise"][data-id="${id}"] [data-region="verdict"]`);

/** What Check says under each checked exercise, and how it reads: right, wrong, or neither. */
export const readVerdicts = (root: HTMLElement) =>
  Object.fromEntries(
    [...root.querySelectorAll<HTMLElement>('[data-region="exercise"]')].flatMap((exercise) => {
      const verdict = exercise.querySelector<HTMLElement>('[data-region="verdict"]');
      return verdict
        ? [[exercise.dataset.id, { text: verdict.textContent?.trim(), tone: verdict.dataset.tone }]]
        : [];
    }),
  );
