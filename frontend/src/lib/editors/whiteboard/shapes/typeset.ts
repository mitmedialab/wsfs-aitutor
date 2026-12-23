/** LaTeX as HTML, drawn by KaTeX: what the math and worked-steps shapes put on the page. */
import katex from "katex";

import { escape } from "../../reading/render";

/**
 * `latex` typeset, or, when KaTeX cannot, the LaTeX as text.
 *
 * AS TEXT, NOT AS IT IS. Anybody who can write a board chooses this, and it
 * is put on the page as HTML: `throwOnError: false` covers what KaTeX cannot
 * parse, but thousands of nested braces run it out of stack, and it throws.
 */
export const typeset = (latex: string, displayMode: boolean): string => {
  try {
    return katex.renderToString(latex || "\\square", { displayMode, throwOnError: false, output: "html" });
  } catch {
    return escape(latex);
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { tagsWhenTooDeep } from "./typeset.harness";

declare namespace typeset {
  /** markup in LaTeX too deep for KaTeX is shown, never made */
  export type TooDeep = Expect<Invoke<typeof tagsWhenTooDeep, []>, "=", { throws: true; tags: 0 }>;
}
