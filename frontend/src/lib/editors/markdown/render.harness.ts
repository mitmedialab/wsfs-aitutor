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

const INERT = new Set(
  ("a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li ol p pre q rp rt ruby " +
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
