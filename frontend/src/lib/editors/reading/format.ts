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
import type { Format } from "../../json/document";
import type { Json } from "../../json/parse";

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
export const parseChoices = (answer: string) =>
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
  keyedLists: [["blocks"]],
  empty: () => ({ title: "", blocks: [] }),
  read: (value: Json | undefined): Reading => {
    const root = object(value);
    const seenIds = new Set<string>();
    const blocks: Block[] = [];
    for (const raw of Array.isArray(root.blocks) ? root.blocks : []) {
      const one = object(raw);
      const id = text(one.id);
      const kind = text(one.kind) as Kind;
      if (id === "" || seenIds.has(id) || !KINDS.has(kind)) continue;
      seenIds.add(id);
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
  const choices = parseChoices(block.answer);
  return block.options.every((option, index) => option.correct === choices.has(letter(index)));
};

/**
 * What Check says to an answered `choice` or `multi`. It never names an
 * option they did not pick: the view marks only their own picks, with the
 * note on each, so a wrong answer is a hint and not the answer key.
 */
export const verdict = (block: Block) => {
  if (right(block)) return "Right!";
  const choices = parseChoices(block.answer);
  const wrong = block.options.filter((option, index) => choices.has(letter(index)) && !option.correct);
  if (wrong.length === 0) return "Not quite: there is more to pick.";
  return wrong.some((option) => option.why !== "")
    ? "Not quite: see the note beside each red pick."
    : `Not quite: the red ${wrong.length === 1 ? "pick isn't" : "picks aren't"} right.`;
};

/**
 * How Check's word on an exercise reads, which is what colors it. A pick is
 * right or wrong. A short or code answer isn't graded: what Check says to it
 * -- the expected answer to compare with, or that it was saved -- is neither,
 * however the answer compares.
 */
export const tone = (block: Block): "right" | "wrong" | "neither" =>
  block.kind === "choice" || block.kind === "multi" ? (right(block) ? "right" : "wrong") : "neither";

/** The reading in words, for the tutor: each exercise, its options, and where the student is. */
export const describe = (reading: Reading) => {
  const exercises = reading.blocks.filter(isExercise);
  const answeredExercises = exercises.filter((block) => block.answer.trim() !== "");
  const lines = [
    `Interactive reading: ${reading.title || "(untitled)"}`,
    `${exercises.length} exercises; ${answeredExercises.length} answered, ${answeredExercises.filter((b) => b.checked).length} checked.`,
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

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { changedLines, together, describeAfter } from "./format.harness";

declare namespace READING {
  /** reading a file: junk, blocks with no id or an unknown kind, and a second copy of an id are skipped; missing fields are empty */
  export type Read = Table<
    typeof READING.read,
    [
      [
        args: [
          value: {
            title: 7;
            blocks: [
              { id: "a"; kind: "choice"; prompt: "Q"; options: [{ text: "x"; correct: "yes" }, "junk"]; answer: "a"; checked: 1 },
              { kind: "text"; text: "no id" },
              { id: "b"; kind: "essay" },
              { id: "a"; kind: "text"; text: "copy" },
              ["junk"],
            ];
          },
        ],
        expected: {
          title: "";
          blocks: [
            {
              id: "a";
              kind: "choice";
              text: "";
              prompt: "Q";
              options: [{ text: "x"; correct: false; why: "" }, { text: ""; correct: false; why: "" }];
              expected: "";
              answer: "a";
              checked: false;
            },
          ];
        },
      ],
      [args: [value: "not a reading"], expected: { title: ""; blocks: [] }],
    ]
  >;

  /**
   * THE CLAIM: a student's copy is the starter plus a line per exercise --
   * answering changes that exercise's `answer` line, checking its `checked`
   * line, and nothing else moves
   */
  export type ChangedLines = Table<
    typeof changedLines,
    [
      [args: [{ pick: "c1"; option: 1 }], expected: { lines: true; changedLines: ['"answer": "b",'] }],
      [args: [{ pick: "c1"; option: 1 }, { check: "c1" }], expected: { lines: true; changedLines: ['"answer": "b",', '"checked": true'] }],
      [
        args: [{ pick: "m1"; option: 0 }, { pick: "m1"; option: 2 }, { check: "m1" }],
        expected: { lines: true; changedLines: ['"answer": "a,c",', '"checked": true'] },
      ],
      [args: [{ type: "2"; exercise: "s1"; at: 0 }, { check: "s1" }], expected: { lines: true; changedLines: ['"answer": "2",', '"checked": true'] }],
      /** code with quotes and a new line in it is still one line of the file */
      [
        args: [{ type: 'xs = [1]\nprint("xs")'; exercise: "k1"; at: 0 }],
        expected: { lines: true; changedLines: ['"answer": "xs = [1]\\nprint(\\"xs\\")",'] },
      ],
      /** changing a checked answer un-checks it: the file is back to one changed line */
      [
        args: [{ pick: "c1"; option: 0 }, { check: "c1" }, { pick: "c1"; option: 1 }],
        expected: { lines: true; changedLines: ['"answer": "b",'] },
      ],
      /** un-picking the only pick of a select-all leaves the file as it started */
      [args: [{ pick: "m1"; option: 1 }, { pick: "m1"; option: 1 }], expected: { lines: true; changedLines: [] }],
    ]
  >;

  /** two tabs answering at once, or a tab and the tutor: one reading, nobody's answer lost */
  export type Together = Table<
    typeof together,
    [
      /** different exercises: both kept */
      [
        args: [{ pick: "c1"; option: 1 }, { type: "print(xs)"; exercise: "k1"; at: 0 }],
        expected: { same: true; valid: true; answers: { c1: "b"; k1: "print(xs)" }; checkedIds: [] },
      ],
      /** both typing in one answer: both typings kept, as text merges */
      [
        args: [{ type: "ab"; exercise: "s1"; at: 0 }, { type: "cd"; exercise: "s1"; at: 0 }],
        expected: { same: true; valid: true; answers: { s1: "abcd" }; checkedIds: [] },
      ],
      /** checking one while picking in another */
      [
        args: [{ check: "s1" }, { pick: "m1"; option: 2 }],
        expected: { same: true; valid: true; answers: { m1: "c" }; checkedIds: ["s1"] },
      ],
      /** the tutor changing the reading's text while the student types an answer */
      [
        args: [{ tutor: [{ op: "set"; path: "blocks[0].text"; value: "## Lists\n\nSquare brackets make a list." }] }, { type: "2"; exercise: "s1"; at: 0 }],
        expected: { same: true; valid: true; answers: { s1: "2" }; checkedIds: [] },
      ],
    ]
  >;

  /** what the tutor is told: every exercise with its options, the right ones marked, and each answer and whether it is right */
  export type Description = Table<
    typeof describeAfter,
    [
      [
        args: [{ pick: "m1"; option: 0 }, { pick: "m1"; option: 1 }, { check: "m1" }, { type: "3"; exercise: "s1"; at: 0 }],
        expected: [
          "Interactive reading: Lists",
          "4 exercises; 2 answered, 1 checked.",
          "Exercise c1 (choice): What is `[1, 2][0]`?",
          "  a) 2",
          "  b) 1  [correct]",
          "  not answered yet",
          "Exercise m1 (multi): Which are lists?",
          "  a) [1]  [correct]",
          "  b) (1,)",
          "  c) []  [correct]",
          "  answer: a,b -- not right",
          "Exercise s1 (short): What does `len([5, 6])` give?",
          "  answer: 3 (not checked yet)",
          "Exercise k1 (code): Print the list `xs`.",
          "  not answered yet",
        ],
      ],
    ]
  >;
}

declare namespace verdict {
  /** Check's word on a pick: never naming an option they did not pick */
  export type Says = Table<
    typeof verdict,
    [
      [args: [block: { id: "m"; kind: "multi"; text: ""; prompt: ""; options: [{ text: "a"; correct: true; why: "" }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "a,b"; checked: true }], expected: "Right!"],
      /** too few: says there is more, not which */
      [args: [block: { id: "m"; kind: "multi"; text: ""; prompt: ""; options: [{ text: "a"; correct: true; why: "" }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "a"; checked: true }], expected: "Not quite: there is more to pick."],
      /** a wrong pick with a note: points at the note */
      [args: [block: { id: "c"; kind: "choice"; text: ""; prompt: ""; options: [{ text: "a"; correct: false; why: "Counting starts at 0." }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "a"; checked: true }], expected: "Not quite: see the note beside each red pick."],
      /** wrong picks with no notes */
      [args: [block: { id: "m"; kind: "multi"; text: ""; prompt: ""; options: [{ text: "a"; correct: false; why: "" }, { text: "b"; correct: false; why: "" }, { text: "c"; correct: true; why: "" }]; expected: ""; answer: "a,b"; checked: true }], expected: "Not quite: the red picks aren't right."],
    ]
  >;
}

declare namespace tone {
  /** right and wrong are for picks; what Check says to a short or code answer is neither, even when it is the expected answer */
  export type Reads = Table<
    typeof tone,
    [
      [args: [block: { id: "c"; kind: "choice"; text: ""; prompt: ""; options: [{ text: "a"; correct: false; why: "" }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "b"; checked: true }], expected: "right"],
      [args: [block: { id: "c"; kind: "choice"; text: ""; prompt: ""; options: [{ text: "a"; correct: false; why: "" }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "a"; checked: true }], expected: "wrong"],
      /** too few picks is not right */
      [args: [block: { id: "m"; kind: "multi"; text: ""; prompt: ""; options: [{ text: "a"; correct: true; why: "" }, { text: "b"; correct: true; why: "" }]; expected: ""; answer: "a"; checked: true }], expected: "wrong"],
      /** THE ONE THAT WENT WRONG: "Compare: 10", having written 10, was drawn as a wrong pick is */
      [args: [block: { id: "s"; kind: "short"; text: ""; prompt: ""; options: []; expected: "10"; answer: "10"; checked: true }], expected: "neither"],
      [args: [block: { id: "s"; kind: "short"; text: ""; prompt: ""; options: []; expected: "10"; answer: "ten"; checked: true }], expected: "neither"],
      [args: [block: { id: "k"; kind: "code"; text: ""; prompt: ""; options: []; expected: "print(xs)"; answer: "print(xs)"; checked: true }], expected: "neither"],
      /** with nothing to compare with, Check says it was saved */
      [args: [block: { id: "s"; kind: "short"; text: ""; prompt: ""; options: []; expected: ""; answer: "10"; checked: true }], expected: "neither"],
    ]
  >;
}
