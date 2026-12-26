/**
 * How a line ends in an open file: with a line feed, "\n", and nothing else.
 *
 * A file can come with others: "\r\n" from Windows or from Python's `csv`, and
 * once in a long while "\r" alone. Monaco ends every line of a model one way,
 * so an editor would show fewer characters than such a text has, and the two are
 * matched by offsets. So a document has line feeds: the backend makes it with
 * them, and whatever a browser writes into it is given them first. The file
 * keeps what it has until somebody writes it.
 */

/** `text` with a line feed at the end of every line. A "\r" alone ends one too, as it does for Monaco and Python. */
export const lineFeeds = (text: string): string => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Table } from "../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace lineFeeds {
  export type EveryEnd = Table<
    typeof lineFeeds,
    [
      [args: ["a\nb\n"], expected: "a\nb\n"],
      [args: ["a\r\nb\r\n"], expected: "a\nb\n"],
      [args: ["a\rb"], expected: "a\nb"],
      /** a blank line stays one */
      [args: ["a\r\n\r\nb\r\r\nc"], expected: "a\n\nb\n\nc"],
    ]
  >;
}
