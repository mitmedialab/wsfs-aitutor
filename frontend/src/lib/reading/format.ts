/**
 * An interactive reading: a `.reading` file is JSON -- the reading's text in
 * blocks, with exercises among them -- and a student's work is the answers.
 *
 * THE STARTER FILE IS THE WHOLE READING, every `answer` empty. Answering
 * fills that one field in, so what a student's copy adds to the starter's
 * text is one line per exercise answered: the file system keeps the
 * starter's text once (`wsfs_texts`) and each write as the edit from the
 * text before it. And the tutor reads the reading and the answers together.
 *
 *     { "title": "Reading 1",
 *       "blocks": [
 *         { "id": "intro", "kind": "text", "text": "Code is the language of computers." },
 *         { "id": "1.3", "kind": "choice", "prompt": "What does print(1+1) show?",
 *           "options": [{ "text": "2", "correct": true, "why": "" },
 *                       { "text": "1+1", "correct": false, "why": "It runs the sum." }],
 *           "answer": "" } ] }
 *
 * Kinds: `text` (Markdown-ish: `## ` headings, `- ` bullets, ``` code),
 * `choice` (one option; answer `"b"`), `multi` (any; answer `"a,c,d"`),
 * `short` (answer is what they wrote) and `code` (answer is their code).
 * An option's `correct` and `why` are the feedback shown once they check.
 */
import type { Format } from "../json/document";
import type { Json } from "../json/parse";

export type Kind = "text" | "choice" | "multi" | "short" | "code";

export type Option = { text: string; correct: boolean; why: string };

export type Block = {
  id: string;
  kind: Kind;
  /** For `text`: the text. */
  text: string;
  /** For an exercise: the question. */
  prompt: string;
  options: Option[];
  /** For `short` and `code`: what a good answer looks like, shown once they check. */
  expected: string;
  /** The student's answer; empty until they answer. */
  answer: string;
  /** Whether they have pressed Check. */
  checked: boolean;
};

export type Reading = { title: string; blocks: Block[] };

const KINDS = new Set<Kind>(["text", "choice", "multi", "short", "code"]);

const text = (value: unknown) => (typeof value === "string" ? value : "");
const object = (value: unknown): Record<string, Json> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, Json>) : {};

/** The letter an option is answered by: a, b, c... */
export const letter = (index: number) => String.fromCharCode(97 + index);

/** The letters a `multi` answer holds, or a `choice` answer's one. */
export const chosen = (answer: string) =>
  new Set(
    answer
      .split(",")
      .map((one) => one.trim())
      .filter(Boolean),
  );

export const isExercise = (block: Block) => block.kind !== "text";

export const READING: Format<Reading> = {
  policy: {
    // What a student types merges by character: a short answer, their code.
    text: (path, kind) => kind === "string" && path.length === 3 && path[0] === "blocks" && path[2] === "answer",
  },
  keyed: [["blocks"]],
  empty: () => ({ title: "", blocks: [] }),
  read: (value: Json | undefined): Reading => {
    const root = object(value);
    const seen = new Set<string>();
    const blocks: Block[] = [];
    for (const raw of Array.isArray(root.blocks) ? root.blocks : []) {
      const one = object(raw);
      const id = text(one.id);
      const kind = text(one.kind) as Kind;
      if (id === "" || seen.has(id) || !KINDS.has(kind)) continue;
      seen.add(id);
      blocks.push({
        id,
        kind,
        text: text(one.text),
        prompt: text(one.prompt),
        options: (Array.isArray(one.options) ? one.options : []).map((option) => {
          const o = object(option);
          return { text: text(o.text), correct: o.correct === true, why: text(o.why) };
        }),
        expected: text(one.expected),
        answer: text(one.answer),
        checked: one.checked === true,
      });
    }
    return { title: text(root.title), blocks };
  },
};

/** Whether an answered `choice` or `multi` is right: exactly the correct options. */
export const right = (block: Block) => {
  const picked = chosen(block.answer);
  return block.options.every((option, index) => option.correct === picked.has(letter(index)));
};

/** The reading in words, for the tutor: each exercise, its options, and where the student is. */
export const describe = (reading: Reading) => {
  const exercises = reading.blocks.filter(isExercise);
  const answered = exercises.filter((block) => block.answer.trim() !== "");
  const lines = [
    `Interactive reading: ${reading.title || "(untitled)"}`,
    `${exercises.length} exercises; ${answered.length} answered, ${answered.filter((b) => b.checked).length} checked.`,
  ];
  for (const block of exercises) {
    lines.push(`Exercise ${block.id} (${block.kind}): ${block.prompt}`);
    block.options.forEach((option, index) =>
      lines.push(`  ${letter(index)}) ${option.text}${option.correct ? "  [correct]" : ""}`),
    );
    if (block.answer.trim() === "") lines.push("  not answered yet");
    else {
      const verdict =
        block.kind === "choice" || block.kind === "multi" ? (right(block) ? " -- right" : " -- not right") : "";
      lines.push(`  answer: ${block.answer}${block.checked ? verdict : " (not checked yet)"}`);
    }
  }
  return lines.join("\n");
};
