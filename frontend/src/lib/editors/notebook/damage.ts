/**
 * What can still be read from a notebook whose text does not parse.
 *
 * Where the list of cells is, and each cell, from the file's LAYOUT rather
 * than the parse -- which lets a cell missing its closing brace swallow the
 * cells after it (`cellsSpan`, `cellSpans`); what a damaged cell's source
 * still says, line by line (`sourceOf`); and which cells a broken list
 * still holds, to write back over it (`mendCells`). The judge
 * (`judge.ts`) and the repairs (`repairs.ts`) read broken text through
 * these.
 */
import type { Span } from "../../json/parse";
import { parsesAsCell } from "./nbformat";

const end = (span: Span) => span.offset + span.length;

/**
 * What a damaged cell's `source` still says, line by line -- so that writing
 * the cell back as it last read keeps what was typed into it since.
 *
 * Lines are strings in a list, and two people editing one cell break that
 * list in a few ways that lose nothing if read sensibly: one person erases a
 * line's last character (its quotes go) while another types into it, leaving
 * the typing bare between the brackets -- `[丝]`; one joins two lines while
 * another types, leaving two strings with no comma between them. Every
 * string in the list is a line, and bare text between them is a line too.
 * Undefined -- and the cell goes back to its last reading -- for anything
 * else: no list, a bracket or brace or colon outside a string, an escape
 * outside one.
 */
export const sourceOf = (cell: string): string[] | undefined => {
  const opening = /"source"\s*:\s*\[/.exec(cell);
  if (opening === null) return undefined;
  const lines: string[] = [];
  let bare = "";
  const keep = () => {
    if (bare.trim() !== "") lines.push(bare.trim());
    bare = "";
  };
  for (let at = opening.index + opening[0].length; at < cell.length; at++) {
    const char = cell[at];
    if (char === "]") {
      keep();
      return lines;
    }
    if (char === '"') {
      keep();
      const string = /^"(?:[^"\\\n]|\\.)*"/.exec(cell.slice(at));
      if (string === null) return undefined;
      lines.push(JSON.parse(string[0]) as string);
      at += string[0].length - 1;
    } else if (char === ",") keep();
    else if ("[{}:\\".includes(char)) return undefined;
    else bare += char;
  }
  return undefined;
};

/**
 * The list of cells -- from `[` to `]` -- read from the LAYOUT: the line
 * that opens it, and the line one level in from the file's edge that
 * closes it before the notebook's metadata. Undefined when not laid out so.
 */
export const cellsSpan = (text: string): Span | undefined => {
  const openingMatch = /^([ \t]*)"cells"\s*:\s*\[/m.exec(text);
  if (openingMatch === null) return undefined;
  const from = openingMatch.index + openingMatch[0].length - 1;
  const closingPattern = new RegExp(`^${openingMatch[1]}\\],?[ \\t]*$`, "gm");
  closingPattern.lastIndex = from;
  let last: RegExpExecArray | null = null;
  for (
    let match = closingPattern.exec(text);
    match !== null;
    match = closingPattern.exec(text)
  ) {
    last = match;
    // The first closing line followed by the notebook's own fields.
    if (
      /^\s*"(metadata|nbformat|nbformat_minor)"/.test(
        text.slice(match.index + match[0].length + 1),
      )
    )
      break;
  }
  if (last === null) return undefined;
  const to = last.index + last[0].indexOf("]") + 1;
  return { offset: from, length: to - from };
};

/** Where the object opening at `at` closes: braces counted outside strings. */
const closingBrace = (text: string, at: number): number | undefined => {
  let depth = 0;
  for (let n = at; n < text.length; n++) {
    const char = text[n];
    if (char === '"') {
      for (n++; n < text.length && text[n] !== '"'; n++) if (text[n] === "\\") n++;
    } else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return n;
  }
  return undefined;
};

/**
 * The cells to write back over a broken list, as `json/list-repairs.ts`'s `mended`
 * does for a deck: every cell that still reads whole somewhere in the
 * stretch (`from` to `to`) as it reads NOW, typing since the last clean
 * reading and all; every other cell as it last read cleanly, after the one
 * before it, if its id is still anywhere in the text. A cell whose id is
 * gone was removed, and stays removed.
 */
export const mendCells = (text: string, stretches: [from: number, to: number][], last: unknown[]): unknown[] => {
  const idOf = (value: unknown) =>
    value !== null && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : undefined;
  const out: unknown[] = [];
  const placedIds = new Set<string>();
  for (const [from, to] of stretches)
    for (let at = text.indexOf("{", from); at >= 0 && at < to; ) {
      const close = closingBrace(text, at);
      if (close !== undefined && close < to && parsesAsCell(text.slice(at, close + 1))) {
        const value = JSON.parse(text.slice(at, close + 1)) as unknown;
        const id = idOf(value)!;
        if (!placedIds.has(id)) {
          out.push(value);
          placedIds.add(id);
        }
        at = text.indexOf("{", close + 1);
        continue;
      }
      at = text.indexOf("{", at + 1);
    }
  last.forEach((cell, index) => {
    const id = idOf(cell);
    if (id === undefined || placedIds.has(id) || !text.includes(JSON.stringify(id))) return;
    const after = last.slice(0, index).map(idOf).findLast((one) => one !== undefined && placedIds.has(one));
    out.splice(after === undefined ? 0 : out.findIndex((one) => idOf(one) === after) + 1, 0, cell);
    placedIds.add(id);
  });
  return out;
};

/**
 * Each cell's span, read from the file's LAYOUT -- a cell's braces on lines
 * of their own, one level in from the list, as Jupyter and this notebook
 * write them -- rather than from the parse, which lets a cell missing its
 * closing brace swallow the cells after it. Undefined when the file is not
 * laid out like that.
 */
export const cellSpans = (text: string): Span[] | undefined => {
  const openingMatch = /^([ \t]*)"cells"\s*:\s*\[[ \t]*$/m.exec(text);
  if (openingMatch === null) return undefined;
  let at = openingMatch.index + openingMatch[0].length + 1;
  const spans: Span[] = [];
  let indent: string | undefined;
  let start: number | undefined;
  while (at < text.length) {
    const lineEnd =
      text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at);
    const line = text.slice(at, lineEnd);
    const lead = /^[ \t]*/.exec(line)![0];
    const rest = line.slice(lead.length);
    if (rest.trim() === "") {
      // Whitespace a removal left behind: nothing.
      at = lineEnd + 1;
      continue;
    }
    if (indent === undefined) {
      if (rest !== "{" && !rest.startsWith("{") && !rest.startsWith("]"))
        return undefined;
      indent = lead;
    }
    if (lead === indent) {
      if (/^\{\s*$/.test(rest) || (start === undefined && rest.startsWith("{")))
        start = at + lead.length;
      else if (/^\},?\s*$/.test(rest) && start !== undefined) {
        spans.push({ offset: start, length: at + lead.length + 1 - start });
        start = undefined;
      } else if (/^\}\s*,?\s*\{\s*$/.test(rest) && start !== undefined) {
        /*
         * One cell's end and the next one's start on one line, `}{`: the
         * comma between them taken by a removal beside an insertion. Two
         * cells -- not one span running on through the second, which reads
         * as no cell at all and had settling take the first for debris,
         * with whatever was being typed into it.
         */
        spans.push({ offset: start, length: at + lead.length + 1 - start });
        start = at + lead.length + rest.indexOf("{");
      } else if (rest.startsWith("]")) return spans;
      else if (rest.startsWith(",")) {
        /* a comma left on a line of its own: settled elsewhere */
      } else if (start === undefined) return undefined;
    } else if (indent !== undefined && lead.length < indent.length) {
      return rest.startsWith("]") ? spans : undefined;
    }
    at = lineEnd + 1;
  }
  return undefined;
};
