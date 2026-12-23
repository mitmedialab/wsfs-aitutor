/**
 * A tool's answer, cut to what the server takes.
 *
 * An answer with more text than it takes is refused whole, and then the
 * tutor waits two minutes for one that never comes. A large board or
 * document is cut short instead, and says so.
 */
import type { ToolAnswer } from "./tools";

/** `ToolAnswer.text` in `backend/llms/tutor/contract.py`: change one, change both. */
export const MOST_ANSWER_TEXT = 32_000;
const CUT = "\n…(cut)";

/** `answer`, with no more text than the server takes. */
export const fitAnswer = (answer: ToolAnswer): ToolAnswer =>
  answer.text.length <= MOST_ANSWER_TEXT
    ? answer
    : { ...answer, text: answer.text.slice(0, MOST_ANSWER_TEXT - CUT.length) + CUT };

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { fitTextOf } from "./fit-answer.harness";

declare namespace fitAnswer {
  /** what fits goes as it is; more is cut to exactly what the server takes, and says so */
  export type Fits = Table<
    typeof fitTextOf,
    [
      [args: [length: 32000], expected: { length: 32000; cut: false }],
      [args: [length: 32001], expected: { length: 32000; cut: true }],
      [args: [length: 90000], expected: { length: 32000; cut: true }],
    ]
  >;
}
