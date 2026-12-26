/**
 * Where a Markdown file's links and pictures lead: a website, a file of the
 * workspace, or a heading of the file itself.
 *
 * A link to a file, or to a heading, is never an address of the page's own: a
 * browser would resolve `notes.md` against the app and leave it. It carries
 * what was written in `data-address`, and `MarkdownView.svelte` follows it.
 *
 * A PICTURE FROM A WEBSITE IS NOT LOADED, only linked to. Loading it asks a
 * server chosen by whoever wrote the file, and tells it that this person, at
 * this address, has the file open now: a student could have that of a
 * teacher. GitHub puts a server of its own in between; there is none here.
 * (Most would not show anyway: the page is cross-origin isolated, for the
 * Python kernel, and refuses pictures whose servers have not agreed to it.)
 */
import type { Element, Root } from "hast";
import { visitParents } from "unist-util-visit-parents";

/** Where an address leads. */
export type Target =
  | { to: "web"; href: string }
  /** A file of the workspace, by its path. */
  | { to: "file"; path: string }
  /** A heading, or a note, of the file itself, by its id without `ID_PREFIX`. */
  | { to: "here"; id: string };

/** What every id a file gives is put behind, so that none is the page's own. */
export const ID_PREFIX = "user-content-";

const WORKSPACE = "https://workspace.invalid";
const WEB = new Set(["http:", "https:", "mailto:"]);

/** One character, encoded: of one to four bytes, each `%` and two digits. */
const ENCODED = /%[0-7][0-9a-f]|%[cd][0-9a-f]%[89ab][0-9a-f]|%e[0-9a-f](?:%[89ab][0-9a-f]){2}|%f[0-7](?:%[89ab][0-9a-f]){3}/gi;

/** Each character by itself, so that one that is no character (`100%.md`, `%ff`) is left as it is and the rest is decoded. */
const decoded = (text: string) =>
  text.replace(ENCODED, (character) => {
    try {
      return decodeURIComponent(character);
    } catch {
      return character;
    }
  });

/** Where `address`, written in the file at `path`, leads; undefined for nowhere to follow it to. */
export const targetOf = (address: string, path = ""): Target | undefined => {
  if (address.startsWith("#")) return { to: "here", id: decoded(address.slice(1)) };
  const from = path.split("/").map(encodeURIComponent).join("/");
  const url = URL.canParse(address, `${WORKSPACE}/${from}`) ? new URL(address, `${WORKSPACE}/${from}`) : undefined;
  if (url === undefined || !WEB.has(url.protocol)) return undefined;
  if (url.origin !== WORKSPACE) return { to: "web", href: url.href };
  return { to: "file", path: decoded(url.pathname).replace(/^\/+|\/+$/g, "") };
};

const asWebLink = (href: string) => ({ href, target: "_blank", rel: ["noopener", "noreferrer"] });

const linkTo = (node: Element) => {
  const address = String(node.properties.href);
  const target = targetOf(address);
  delete node.properties.href;
  if (target?.to === "web") Object.assign(node.properties, asWebLink(target.href));
  // An address all the same, or it is no link to a keyboard or a screen reader.
  else if (target) Object.assign(node.properties, { href: `#${address.replace(/^#/, "")}`, dataAddress: address });
};

const pictureAt = (node: Element, isInLink: boolean) => {
  const address = String(node.properties.src ?? "");
  const target = targetOf(address);
  delete node.properties.src;
  // Ours, of a number: the app's own styles make every picture as high as its width asks for.
  if (/^\d{1,5}$/.test(String(node.properties.height ?? ""))) node.properties.style = `max-height: ${node.properties.height}px`;
  if (target?.to === "file") node.properties.dataAddress = address;
  if (target?.to !== "web") return;
  const { hostname, pathname } = new URL(target.href);
  const name = String(node.properties.alt || pathname.split("/").at(-1) || hostname);
  node.tagName = isInLink ? "span" : "a";
  node.properties = {
    className: ["remote-picture"],
    title: `A picture at ${hostname}, not loaded here`,
    ...(isInLink ? {} : asWebLink(target.href)),
  };
  node.children = [{ type: "text", value: name }];
};

/** A rehype plugin, used after sanitizing: every link and picture led where it goes. */
export const leadAddresses = () => (tree: Root) =>
  visitParents(tree, "element", (node, ancestors) => {
    if (node.tagName === "a" && node.properties.href !== undefined) linkTo(node);
    if (node.tagName === "img") pictureAt(node, ancestors.some((one) => one.type === "element" && one.tagName === "a"));
  });

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace targetOf {
  /**
   * From `notes/week 1/plan.md`: files beside it, above it and from the top;
   * websites, also without their protocol and however the slashes lean; and
   * nowhere for what a click must not start.
   */
  export type Leads = Table<
    typeof targetOf,
    [
      [args: [address: "other.md", path: "notes/week 1/plan.md"], expected: { to: "file"; path: "notes/week 1/other.md" }],
      [args: [address: "./my%20file.md?raw=1#top", path: "notes/week 1/plan.md"], expected: { to: "file"; path: "notes/week 1/my file.md" }],
      [args: [address: "../../main.py", path: "notes/week 1/plan.md"], expected: { to: "file"; path: "main.py" }],
      [args: [address: "../../../../../main.py", path: "notes/week 1/plan.md"], expected: { to: "file"; path: "main.py" }],
      [args: [address: "/data/x.csv", path: "notes/week 1/plan.md"], expected: { to: "file"; path: "data/x.csv" }],
      [args: [address: "folder/", path: "a.md"], expected: { to: "file"; path: "folder" }],
      [args: [address: "100%.md", path: "a.md"], expected: { to: "file"; path: "100%.md" }],
      /** what can't be decoded leaves the rest of the name decoded */
      [args: [address: "50%25%20or%20100%.md", path: "a.md"], expected: { to: "file"; path: "50% or 100%.md" }],
      [args: [address: "b%C3%A9b%C3%A9/%ff%20.md", path: "a.md"], expected: { to: "file"; path: "bébé/%ff .md" }],
      [args: [address: "#a-heading", path: "a.md"], expected: { to: "here"; id: "a-heading" }],
      [args: [address: "https://example.com/a", path: "a.md"], expected: { to: "web"; href: "https://example.com/a" }],
      [args: [address: "//example.com/a", path: "a.md"], expected: { to: "web"; href: "https://example.com/a" }],
      [args: [address: "/\\example.com/a", path: "a.md"], expected: { to: "web"; href: "https://example.com/a" }],
      [args: [address: "mailto:ada@example.edu", path: "a.md"], expected: { to: "web"; href: "mailto:ada@example.edu" }],
      [args: [address: "javascript:alert(1)", path: "a.md"], expected: undefined],
      [args: [address: " java\tscript:alert(1)", path: "a.md"], expected: undefined],
      [args: [address: "data:text/html,x", path: "a.md"], expected: undefined],
      [args: [address: "blob:https://example.com/x", path: "a.md"], expected: undefined],
    ]
  >;
}
