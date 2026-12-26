/**
 * Alerts, as GitHub has them: a quote whose first line is `[!NOTE]`, or one of
 * the four others, and nothing else, is a note with that name over it. With
 * anything after it on the line, or nothing under it, or in a list, it is a
 * quote like any other.
 */
import type { Blockquote, Paragraph, Root } from "mdast";
import type { VFile } from "vfile";

const MARK = /\[!(note|tip|important|warning|caution)\]\s*$/i;

const titled = (title: string): Paragraph => ({
  type: "paragraph",
  children: [{ type: "text", value: title }],
  data: { hProperties: { className: ["markdown-alert-title"] } },
});

const alert = (quote: Blockquote, kind: string) => {
  const [first, ...rest] = quote.children as [Paragraph, ...Blockquote["children"]];
  const [mark, ...words] = first.children;
  // The mark ends its line, so what else is said is after a line break, which is in the same text or an element.
  const left = mark?.type === "text" ? mark.value.replace(/^\[!\w+\]\s*/, "") : "";
  if (words[0]?.type === "break") words.shift();
  first.children = left === "" ? words : [{ type: "text", value: left }, ...words];
  const said = first.children.length > 0 ? [first, ...rest] : rest;
  if (said.length === 0) return void (first.children = [mark!, ...words]);
  quote.children = [titled(kind[0]!.toUpperCase() + kind.slice(1)), ...said];
  quote.data = { hName: "div", hProperties: { className: ["markdown-alert", `markdown-alert-${kind}`] } };
};

/** A remark plugin: those quotes made into alerts. */
export const remarkAlerts = () => (tree: Root, file: VFile) => {
  const lines = String(file).split(/\r?\n|\r/);
  for (const quote of tree.children) {
    const first = quote.type === "blockquote" ? quote.children[0] : undefined;
    const text = first?.type === "paragraph" ? first.children[0] : undefined;
    if (quote.type !== "blockquote" || text?.type !== "text" || !text.value.startsWith("[!")) continue;
    const kind = MARK.exec(lines[(text.position?.start.line ?? 0) - 1] ?? "")?.[1]?.toLowerCase();
    if (kind) alert(quote, kind);
  }
};
