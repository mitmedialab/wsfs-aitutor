/**
 * How a line ends in an open file: with a line feed, "\n", and nothing else.
 *
 * A file can come with others: "\r\n" from Windows or from Python's `csv`, and
 * once in a long while "\r" alone. Monaco ends every line of a model one way,
 * so an editor on such a text shows fewer characters than the text has, and
 * the two are matched by offsets. So whatever is written into a room's text is
 * written with line feeds (`workspace/room-text.ts`), and an editor shows line
 * feeds whatever the text says (`editors/code/binding.ts`). "\r" can still get
 * in: a room filled from a file that has it, or a write that the backend
 * carries in.
 *
 * IT IS TAKEN OUT BY WHOEVER WRITES NEXT, never for having been seen. Every
 * browser with the file open sees it at once; one that may only read may not
 * write, and one where nobody is typing would store a version of a file that
 * its person only looked at.
 */
import type * as Y from "yjs";

/** `text` with a line feed at the end of every line. A "\r" alone ends one too, as it does for Monaco and Python. */
export const lineFeeds = (text: string): string => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);

/**
 * Make a shared text say `lineFeeds` of what it says.
 *
 * Only the "\r" of a "\r\n" is deleted: two people who do this at once delete
 * the same character. A "\r" alone has to be replaced, so there they would
 * leave an empty line too many.
 */
export const useLineFeeds = (text: Y.Text): void => {
  const said = text.toString();
  if (!said.includes("\r")) return;
  text.doc?.transact(() => {
    for (let at = said.lastIndexOf("\r"); at >= 0; at = at === 0 ? -1 : said.lastIndexOf("\r", at - 1)) {
      if (said[at + 1] !== "\n") text.insert(at + 1, "\n");
      text.delete(at, 1);
    }
  });
};

/** Where an offset in `text` is in `lineFeeds(text)`, which is what an editor shows of it. */
export const toShown = (text: string, at: number): number => {
  let shown = at;
  for (let pair = text.indexOf("\r\n"); pair >= 0 && pair < at; pair = text.indexOf("\r\n", pair + 2)) shown -= 1;
  return shown;
};

/** Where an offset in `lineFeeds(text)` is in `text`. */
export const fromShown = (text: string, shown: number): number => {
  let at = shown;
  for (let pair = text.indexOf("\r\n"); pair >= 0 && pair < at; pair = text.indexOf("\r\n", pair + 2)) at += 1;
  return at;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../suede.nests/dsl.import.meta.vitest.ts";
import type { findEveryPlace, useAtOnce } from "./line-ends.harness";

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

declare namespace useLineFeeds {
  /** One person does it, then two at once, each before hearing of the other, and one of them again. */
  export type AtOnce = Table<
    typeof useAtOnce,
    [
      [args: ["a\r\nb\r\n\r\nc"], expected: { alone: "a\nb\n\nc"; together: "a\nb\n\nc"; again: "a\nb\n\nc" }],
      /** a "\r" alone, which is rare, is an empty line too many when two people do it at once */
      [args: ["a\rb"], expected: { alone: "a\nb"; together: "a\n\nb"; again: "a\n\nb" }],
    ]
  >;
}

declare namespace toShown {
  /** Every place on the screen is found in the text and back, and the letters after it are the same. */
  export type BothWays = Expect<Invoke<typeof findEveryPlace, ["ab\r\n\r\ncd\ne\rf\r\n"]>, "=", { lost: []; besideOthers: [] }>;
}
