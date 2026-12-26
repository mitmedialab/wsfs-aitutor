/**
 * Math in a Markdown file, as GitHub has it: `$...$` in a line and `$$...$$`
 * on lines of its own, set by KaTeX.
 */
import katex from "katex";
import type { Element, Parents, Root } from "hast";
import type { Construct, Extension } from "micromark-util-types";
import type { Processor } from "unified";
import { SKIP, visitParents } from "unist-util-visit-parents";

/** The code of `$`. */
const DOLLAR = 36;

/**
 * "It cost $5 and then $6" IS PROSE. `remark-math` takes any two dollars for
 * math; GitHub wants the first to touch what follows it, the second to touch
 * what goes before it, and no digit right after. A pair that fails is let go
 * while it is read, so its second dollar may still open math of its own.
 */
const touching = (math: Construct): Construct => ({
  ...math,
  // `math` resolves what it read itself, inside the attempt below.
  resolve: undefined,
  tokenize(effects, ok, nok) {
    const start = this.now();
    return effects.attempt(
      math,
      (code) => {
        const said = this.sliceSerialize({ start, end: this.now() });
        const isSingle = !said.startsWith("$$");
        const isLoose = /^\$\s|\s\$$/.test(said) || (code !== null && code >= 48 && code <= 57);
        return isSingle && isLoose ? nok(code) : ok(code);
      },
      nok,
    );
  },
});

/** A remark plugin, used after `remark-math`: which dollars are math. */
export function touchingDollars(this: Processor) {
  const { micromarkExtensions = [] } = this.data() as { micromarkExtensions?: Extension[] };
  for (const extension of micromarkExtensions) {
    const math = extension.text?.[DOLLAR];
    if (math && !Array.isArray(math)) extension.text = { ...extension.text, [DOLLAR]: touching(math) };
  }
}

/**
 * KATEX IS GIVEN THE WRITER'S TEXT AND NOTHING ELSE OF THEIRS. `trust` is off,
 * so no command of its makes a link, loads a picture or sets a style, and
 * `maxSize` keeps `\rule{1000em}{1000em}` from being a page of black. Math that
 * can't be read is shown as it was written, in the app's color for mistakes.
 */
const setMath = (tex: string, displayMode: boolean) =>
  katex.renderToString(tex, {
    displayMode,
    throwOnError: false,
    errorColor: "var(--destructive)",
    strict: false,
    trust: false,
    maxSize: 20,
  });

const isMath = (node: Element) =>
  node.tagName === "code" && Array.isArray(node.properties.className) && node.properties.className.includes("language-math");

const textOf = (node: Element) => node.children.map((child) => (child.type === "text" ? child.value : "")).join("");

/**
 * A rehype plugin: math set where it stands. Only after sanitizing, because
 * what KaTeX writes is trusted as it is (`raw`).
 */
export const setMathInPlace = () => (tree: Root) =>
  visitParents(tree, "element", (node, ancestors) => {
    if (!isMath(node)) return;
    const parent = ancestors.at(-1) as Parents;
    const isBlock = parent.type === "element" && parent.tagName === "pre";
    const [replaced, holder] = isBlock ? [parent, ancestors.at(-2) as Parents] : [node, parent];
    const math = { type: "raw", value: setMath(textOf(node), isBlock), position: replaced.position } as const;
    holder.children.splice((holder.children as unknown[]).indexOf(replaced), 1, math as never);
    return SKIP;
  });
