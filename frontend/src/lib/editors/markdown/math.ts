/**
 * Math in a Markdown file, as GitHub has it: `$...$` or `` $`...`$ `` in a line,
 * and `$$...$$` by itself, on one line or more. Set by KaTeX.
 */
import katex from "katex";
import type { Element, ElementContent, Parents, Root } from "hast";
import type { Root as Source } from "mdast";
// The names of the parts of a formula, which `display` below gives them.
import type {} from "micromark-extension-math";
import type { Code, Construct, Extension, State } from "micromark-util-types";
import type { Processor } from "unified";
import { SKIP, visitParents } from "unist-util-visit-parents";

/** The code of `$`. */
const DOLLAR = 36;

const isWord = (code: Code) => code !== null && code > 0 && /[A-Za-z0-9]/.test(String.fromCodePoint(code));

/**
 * "It cost $5 and then $6" IS PROSE, and so is `print "$a$b"`. `remark-math`
 * takes any two dollars for math. Here, as GitHub's own renderer was seen to
 * do, the first touches what follows it, the second what goes before it, and
 * neither has a letter or a digit on its other side. A pair that fails is let
 * go while it is read, so its second dollar may still open math of its own.
 */
const touching = (math: Construct): Construct => ({
  ...math,
  // `math` resolves what it read itself, inside the attempt below.
  resolve: undefined,
  tokenize(effects, ok, nok) {
    const [start, before] = [this.now(), this.previous];
    return effects.attempt(
      math,
      (code) => {
        const said = this.sliceSerialize({ start, end: this.now() });
        const isSingle = !said.startsWith("$$");
        const isLoose = /^\$\s|\s\$$/.test(said) || isWord(before) || isWord(code);
        return isSingle && isLoose ? nok(code) : ok(code);
      },
      nok,
    );
  },
});

const isEnd = (code: Code) => code === null || code < -2;
const isSpace = (code: Code) => code === 32 || code === -1 || code === -2;

/** `$$` and nothing more on the line: where a formula ends. */
const closingDollars: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    let size = 0;
    const space: State = (code) => {
      if (isEnd(code)) {
        effects.exit("mathFlowFenceSequence");
        return ok(code);
      }
      if (!isSpace(code)) return nok(code);
      effects.consume(code);
      return space;
    };
    const dollars: State = (code) => {
      if (size === 2) return space(code);
      if (code !== DOLLAR) return nok(code);
      effects.consume(code);
      size += 1;
      return dollars;
    };
    return (code) => {
      effects.enter("mathFlowFenceSequence");
      return dollars(code);
    };
  },
};

/**
 * `$$...$$` BY ITSELF, on one line or several, in place of `remark-math`'s.
 * That takes what follows the first dollars on their line for the name of a
 * language, as after ```, and a formula nobody has closed for all the rest of
 * the file. This one begins with two dollars and ends at the first line that
 * ends with two, wherever on the line the writing is. A blank line before
 * that, which TeX has none of either, and it is no formula.
 */
const display: Construct = {
  name: "mathFlow",
  // Until it ends no line begins a list, though `+ 2$$` could.
  concrete: true,
  tokenize(effects, ok, nok) {
    let size = 0;
    const open: State = (code) => {
      if (code === DOLLAR) {
        effects.consume(code);
        size += 1;
        return size > 2 ? nok : open;
      }
      if (size < 2) return nok(code);
      effects.exit("mathFlowFenceSequence");
      effects.exit("mathFlowFence");
      return isEnd(code) ? lineEnd(code) : words(code);
    };
    const lineEnd: State = (code) => {
      if (code === null) return nok(code);
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return lineStart;
    };
    const lineStart: State = (code) => {
      if (this.parser.lazy[this.now().line]) return nok(code);
      if (!isSpace(code)) return isEnd(code) ? nok(code) : words(code);
      effects.enter("linePrefix");
      return indent(code);
    };
    const indent: State = (code) => {
      if (isSpace(code)) {
        effects.consume(code);
        return indent;
      }
      effects.exit("linePrefix");
      return isEnd(code) ? nok(code) : words(code);
    };
    const words: State = (code) => (code === DOLLAR ? effects.attempt(closingDollars, close, value)(code) : value(code));
    const value: State = (code) => {
      effects.enter("mathFlowValue");
      effects.consume(code);
      return more;
    };
    const more: State = (code) => {
      if (!isEnd(code) && code !== DOLLAR) {
        effects.consume(code);
        return more;
      }
      effects.exit("mathFlowValue");
      return isEnd(code) ? lineEnd(code) : words(code);
    };
    const close: State = (code) => {
      effects.exit("mathFlow");
      return ok(code);
    };
    return (code) => {
      effects.enter("mathFlow");
      effects.enter("mathFlowFence");
      effects.enter("mathFlowFenceSequence");
      return open(code);
    };
  },
};

/** `|` in a table is written `\|`, in a formula as in everything else. `remark-gfm` sees to the rest of a cell. */
const readPipes = (tree: Source) =>
  visitParents(tree, "inlineMath", (node, ancestors) => {
    if (!ancestors.some(({ type }) => type === "tableCell")) return;
    const said = node.value.replace(/\\([\\|])/g, (whole, one: string) => (one === "|" ? one : whole));
    node.data = { ...node.data, hChildren: [{ type: "text", value: said }] };
  });

/** A remark plugin, used after `remark-math`: which dollars are math, where it ends, and what it says. */
export function dollars(this: Processor) {
  const { micromarkExtensions = [] } = this.data() as { micromarkExtensions?: Extension[] };
  for (const extension of micromarkExtensions) {
    const math = extension.text?.[DOLLAR];
    if (!math || Array.isArray(math)) continue;
    extension.text = { ...extension.text, [DOLLAR]: touching(math) };
    extension.flow = { ...extension.flow, [DOLLAR]: display };
  }
  return readPipes;
}

/**
 * KATEX IS GIVEN THE WRITER'S TEXT AND NOTHING ELSE OF THEIRS. `trust` is off,
 * so no command of its makes a link, loads a picture or sets a style, and
 * `maxSize` keeps `\rule{1000em}{1000em}` from being a page of black. Math that
 * can't be read is shown as it was written, in the app's color for mistakes.
 *
 * A SHORT FORMULA CAN BE A LONG ONE, by commands it defines itself, and each
 * letter of it takes KaTeX some kilobytes. KaTeX counts how often they are
 * used (`maxExpand`) and not what that comes to, so what is put in their
 * place is counted here.
 */
const setMath = (tex: string, displayMode: boolean): string | undefined => {
  if (tex.length > MOST) return undefined;
  try {
    return katex
      .renderToString(COUNTED + APART + tex, {
        displayMode,
        throwOnError: false,
        errorColor: "var(--destructive)",
        strict: false,
        trust: false,
        maxSize: 20,
        macros: { [COUNTED]: count },
      })
      .replaceAll(COUNTED + APART, "");
  } catch {
    /** Too long, or not a mistake KaTeX knows of: brackets so deep that it ran out of stack. */
    return undefined;
  }
};

/** Of characters in a formula, and of parts put in the place of its commands. */
const MOST = 20_000;

/** Seen nowhere. Put before each formula as a command of its own, which does nothing but `count`. */
const COUNTED = "\u2060";
/** KaTeX joins an accent to the character before it, but not to a space, which is nothing in a formula. */
const APART = " ";

/** What KaTeX gives a command that is a function: what every part of the formula is taken from, and put back into. */
type Expander = { pushTokens: (parts: readonly unknown[]) => void };

const count = (expander: object) => {
  const from = expander as Expander;
  const put = from.pushTokens.bind(from);
  let left = MOST;
  from.pushTokens = (parts) => {
    left -= parts.length;
    if (left < 0) throw new Error("This formula is too long");
    put(parts);
  };
  return "";
};

const isMath = (node: Element) =>
  node.tagName === "code" && Array.isArray(node.properties.className) && node.properties.className.includes("language-math");

/** What it says. In a line, GitHub's other way of writing it is with backticks inside the dollars, which are no part of it. */
const texOf = (node: Element) =>
  node.children
    .map((child) => (child.type === "text" ? child.value : ""))
    .join("")
    .replace(/^`(.*)`$/s, "$1");

/** `tex` as it was written, where KaTeX would have put its own of the same look. */
const mistake = (tex: string): Element => ({
  type: "element",
  tagName: "span",
  properties: { className: ["katex-error"] },
  children: [{ type: "text", value: tex }],
});

/**
 * A rehype plugin: math set where it stands. Only after sanitizing, because
 * what KaTeX writes is trusted as it is (`raw`). Once it has written `most`
 * characters the rest is left as it is: there is more than will be shown.
 */
export const setMathInPlace =
  ({ most }: { most: number }) =>
  (tree: Root) => {
    let written = 0;
    visitParents(tree, "element", (node, ancestors) => {
      if (!isMath(node) || written > most) return;
      const parent = ancestors.at(-1) as Parents;
      const isBlock = parent.type === "element" && parent.tagName === "pre" && parent.children.length === 1;
      const [replaced, holder] = isBlock ? [parent, ancestors.at(-2) as Parents] : [node, parent];
      const tex = texOf(node);
      const value = setMath(tex, isBlock);
      written += value?.length ?? 0;
      const math = value === undefined ? mistake(tex) : { type: "raw" as const, value };
      const at = (holder.children as unknown[]).indexOf(replaced);
      holder.children.splice(at, 1, { ...math, position: replaced.position } as ElementContent);
      return SKIP;
    });
  };
