/**
 * Math in a Markdown file, as GitHub has it: `$...$` in a line and `$$...$$`
 * on lines of its own, set by KaTeX.
 */
import katex from "katex";
import type { Element, ElementContent, Parents, Root } from "hast";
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
 *
 * A formula that defines commands of its own may use them only so often: each
 * use can be as long as the formula, and a line of them would be a million
 * elements.
 */
const setMath = (tex: string, displayMode: boolean): string | undefined => {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      errorColor: "var(--destructive)",
      strict: false,
      trust: false,
      maxSize: 20,
      maxExpand: DEFINES.test(tex) ? 50 : 1000,
    });
  } catch {
    /** Not a mistake it knows of: brackets so deep that it ran out of stack. */
    return undefined;
  }
};

const DEFINES = /\\([egx]?def|let|(re)?newcommand|providecommand)/;

const isMath = (node: Element) =>
  node.tagName === "code" && Array.isArray(node.properties.className) && node.properties.className.includes("language-math");

const textOf = (node: Element) => node.children.map((child) => (child.type === "text" ? child.value : "")).join("");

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
      const tex = textOf(node);
      const value = setMath(tex, isBlock);
      written += value?.length ?? 0;
      const math = value === undefined ? mistake(tex) : { type: "raw" as const, value };
      const at = (holder.children as unknown[]).indexOf(replaced);
      holder.children.splice(at, 1, { ...math, position: replaced.position } as ElementContent);
      return SKIP;
    });
  };
