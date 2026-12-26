/**
 * What `render.ts`'s tests call. Imported by `render.ts` as a type only.
 */
import { render } from "./render";

/** The whole file as drawn, without the line breaks between tags. */
export const drawn = (source: string) =>
  render(source)
    .map(({ html }) => html)
    .join("")
    .replace(/\n+(?=<|$)/g, "");

export const linesOf = (source: string) => render(source).map(({ line, end }) => [line, end]);

/** What each block says. Of a formula, only what is seen. */
export const saidIn = (source: string) =>
  render(source).map(({ html }) => {
    const { body } = new DOMParser().parseFromString(html.replace(/<span class="katex-mathml">.*?<\/math><\/span>/g, ""), "text/html");
    return body.textContent;
  });

/** Each formula, as it was given to KaTeX, and what is said around them, block by block. */
export const formulasIn = (source: string) =>
  render(source).flatMap(({ html }) => {
    const { body } = new DOMParser().parseFromString(html, "text/html");
    const formulas = [...body.querySelectorAll(".katex")].map((one) => {
      const found = [one.closest(".katex-display") ? "block" : "line", one.querySelector("annotation")?.textContent];
      one.remove();
      return found;
    });
    const said = body.textContent.trim();
    return [...formulas, ...(said === "" ? [] : [said])];
  });

const words = (count: number) =>
  Array.from({ length: count }, (_, n) => `## Part ${n}\n\nSome **bold** words, \`code\`, a [link](https://example.com) and $x^2$, over and over.\n`).join("\n");

/** Files that are short, or long, and what they are of. */
const FILES = {
  "a table filled up": `# Start\n\n${"|a".repeat(100)}|\n${"|-".repeat(100)}|\n${"|\n".repeat(5000)}`,
  "a title on every link": `# Start\n\n[a]: b.md "${"t".repeat(5000)}"\n\n${"[a]\n\n".repeat(5000)}`,
  "a formula of its own commands": `# Start\n\n$\\def\\a{${"x".repeat(400)}}${"\\a".repeat(250)}$\n\nThe end.`,
  "an accent, and its own commands": `# Start\n\n$\u0301\\def\\a{${"x".repeat(100)}}${"\\a".repeat(250)}$\n\nThe end.`,
  "an argument over and over": `# Start\n\n$\\def\\a#1{${"#1".repeat(700)}}\\a{${"x".repeat(1500)}}$\n\nThe end.`,
  "60 uses of two commands": `# Start\n\n$$\n\\newcommand{\\RR}{\\mathbb{R}}\\newcommand{\\norm}[1]{\\left\\lVert #1\\right\\rVert}\n${"\\norm{x}+\\RR ".repeat(30)}\n$$\n\nThe end.`,
  "a formula too long": `# Start\n\n$${"x+".repeat(15_000)}x$\n\nThe end.`,
  "formulas without end": `# Start\n\n${`$${"x+".repeat(200)}x$\n\n`.repeat(2000)}`,
  "tags": `# Start\n\n${`${"<b>a</b>".repeat(500)}\n\n`.repeat(230)}`,
  "code of numbers": `# Start\n\n\`\`\`js\n${"1 1 1 1 1 1 1 1\n".repeat(13_500)}\`\`\`\n`,
  "brackets in brackets": `# Start\n\n$${"{".repeat(2500)}$\n\nThe end.`,
  "200 KB of words": words(2000),
} as const;

/** Whether the start and the end of a file are in its drawing, whether that says something is left out, and whether it is more than a page can take at once. */
export const extentOf = (name: keyof typeof FILES) => {
  const html = render(FILES[name]).map((block) => block.html).join("");
  return {
    start: html.includes(">Start</h1>") || html.includes(">Part 0</h2>"),
    end: html.includes("The end.") || html.includes(">Part 1999</h2>"),
    isCut: html.includes('class="left-out"'),
    isHuge: html.length > 7_000_000 || html.split("<").length / 2 > 110_000,
  };
};

/** How many formulas of a file are shown as mistakes. */
export const mistakesIn = (name: keyof typeof FILES) =>
  render(FILES[name]).reduce((count, { html }) => count + html.split('class="katex-error"').length - 1, 0);

const INERT = new Set(
  ("a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li mark ol p pre q rp rt ruby " +
    "s samp section span strike strong sub summary sup table tbody td tfoot th thead tr tt ul var").split(" "),
);
const OWN_CLASS = /^(contains-task-list|task-list-item|footnotes|sr-only|data-footnote-backref|remote-picture|markdown-alert(-\w+)?|hljs(-\w+)?|language-.*|\w+_)$/;
const LEADS_OUT = /^(https?|mailto):/;

/** What is wrong with one attribute of an element of the file's own, if anything. */
const wrongWith = (element: Element, { name, value }: Attr): boolean => {
  switch (name) {
    case "class":
      return ![...element.classList].every((one) => OWN_CLASS.test(one));
    case "id":
    case "name":
      return !value.startsWith("user-content-");
    case "href":
      return !(
        value.startsWith("#") ||
        (LEADS_OUT.test(value) && element.getAttribute("target") === "_blank" && element.getAttribute("rel") === "noopener noreferrer")
      );
    case "type":
      return value !== "checkbox" || !element.hasAttribute("disabled");
    case "style":
      return element.localName !== "img" || !/^max-height: \d+px$/.test(value);
    default:
      return (
        name.startsWith("on") ||
        ["src", "srcset", "style", "action", "formaction", "ping", "background", "tabindex", "accesskey", "usemap", "xlink:href"].includes(name)
      );
  }
};

/** Of what KaTeX made: a drawing of letters. Its styles are its own, and small. */
const wrongInMath = (element: Element): string[] => {
  const style = element.getAttribute("style") ?? "";
  const sizes = [...style.matchAll(/(-?[\d.]+)em/g)].map(([, size]) => Math.abs(Number(size)));
  return [
    ...(["script", "a", "img", "style", "iframe"].includes(element.localName) ? [`<${element.localName}> in math`] : []),
    ...(/url|fixed|absolute|z-index/.test(style) || sizes.some((size) => size > 50) ? [`style="${style}" in math`] : []),
    ...[...element.attributes].filter(({ name }) => /^(on|id$|href$|src$)/.test(name)).map(({ name }) => `${name} in math`),
  ];
};

/**
 * Everything in a file, drawn, that could reach outside it: an element that
 * isn't inert, an attribute that runs, loads, sends, styles or takes a name of
 * the page's, a link that would leave the app in this tab.
 */
export const reachOf = (source: string): string[] => {
  const page = new DOMParser().parseFromString(render(source).map(({ html }) => html).join(""), "text/html");
  return [...page.head.querySelectorAll("*"), ...page.body.querySelectorAll("*")].flatMap((element) => {
    if (element.closest(".katex, .katex-error")) return wrongInMath(element);
    if (element.classList.contains("katex-display")) return [];
    if (!INERT.has(element.localName)) return [`<${element.localName}>`];
    return [...element.attributes].filter((one) => wrongWith(element, one)).map(({ name, value }) => `${element.localName} ${name}="${value}"`);
  });
};
