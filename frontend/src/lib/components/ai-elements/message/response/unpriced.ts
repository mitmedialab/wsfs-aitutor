const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;
const LONE_NUMBER = /\$(\d[\d.,]*)\$(?!\$)/g;

/**
 * Markdown with each number alone in inline math, `$1$`, written `${}1$`, so
 * that the math renderer does not take it for a price.
 *
 * A NUMBER ALONE IN MATH, `$1$`, IS TAKEN FOR A PRICE by the tokenizer's
 * guard (see `message-response.svelte`) -- and declining it does worse than
 * leave two dollars showing: the closing `$` then opens the NEXT span, and
 * every pair after it in the answer is off by one ("Changed $a$ to $1$ --
 * now the tangent at $(1,1)$..." set the words between as math). `{}` in
 * front changes nothing KaTeX draws and is not a price. A real price never
 * has a `$` straight after its number, so prose is untouched; code, inline
 * or fenced, is skipped, and so is display math (`$$1$$`).
 */
export const escapeLoneNumbers = (text: string) =>
  text
    .split(CODE)
    .map((piece, i) => (i % 2 === 1 ? piece : piece.replace(LONE_NUMBER, "${}$1$")))
    .join("");

import type { Table } from "../../../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace escapeLoneNumbers {
  /**
   * A lone number in inline math gains `{}`; prices, display math and code
   * are left exactly as they were.
   */
  export type Rules = Table<
    typeof escapeLoneNumbers,
    [
      [
        args: [text: "Changed $a$ to $1$ -- now the tangent at $(1,1)$"],
        expected: "Changed $a$ to ${}1$ -- now the tangent at $(1,1)$",
      ],
      [args: [text: "So $x = 2.5$ and $0.25$."], expected: "So $x = 2.5$ and ${}0.25$."],
      [args: [text: "It cost $5 and then $6."], expected: "It cost $5 and then $6."],
      [args: [text: "$$1$$"], expected: "$$1$$"],
      [args: [text: "Print `$1$` here."], expected: "Print `$1$` here."],
      [args: [text: "```\necho $1$\n```\nthen $2$"], expected: "```\necho $1$\n```\nthen ${}2$"],
    ]
  >;
}
