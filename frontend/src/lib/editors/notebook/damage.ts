/**
 * What can still be read from a notebook whose text does not parse.
 *
 * Where each cell is, from the file's LAYOUT rather than the parse -- which
 * lets a cell missing its closing brace swallow the cells after it
 * (`cellSpans`); and what a damaged cell's source still says, line by line
 * (`sourceOf`). The judge (`judge.ts`) and the repairs (`repairs.ts`) read
 * broken text through these.
 */
import type { Span } from "../../json/parse";
import { wholeObjectsIn } from "../../json/whole-objects";
import { parsesAsCell } from "./nbformat";

/**
 * What a damaged cell's `source` still says, line by line -- so that settling
 * takes nothing out of it that is somebody's line -- and where in the cell the
 * list is, brackets included.
 *
 * Lines are strings in a list, and two people editing one cell break that
 * list in a few ways that lose nothing if read sensibly: one person erases a
 * line's last character (its quotes go) while another types into it, leaving
 * the typing bare between the brackets -- `[丝]`; one joins two lines while
 * another types, leaving two strings with no comma between them. Every
 * string in the list is a line, and bare text between them is a line too.
 * Undefined for anything else: no list, a bracket or brace or colon outside a string, an escape
 * outside one.
 */
export const sourceOf = (cell: string): (Span & { lines: string[] }) | undefined => {
  const opening = /"source"\s*:\s*\[/.exec(cell);
  if (opening === null) return undefined;
  const from = opening.index + opening[0].length - 1;
  const lines: string[] = [];
  let bare = "";
  const keep = () => {
    if (bare.trim() !== "") lines.push(bare.trim());
    bare = "";
  };
  for (let at = from + 1; at < cell.length; at++) {
    const char = cell[at];
    if (char === "]") {
      keep();
      return { lines, offset: from, length: at + 1 - from };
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

/** How a cell starts: with one of its own fields, whichever comes first. */
const CELL_START = /\{(?=\s*"(?:attachments|cell_type|execution_count|id|metadata|outputs|source)"\s*:)/g;

/** Every whole cell in `text`, whatever state the text around it is in. */
export const wholeCellsIn = (text: string): Span[] => wholeObjectsIn(text, CELL_START, parsesAsCell);

/** Where every other cell starts, up to where the next one does: its own end can't be told. */
export const brokenCellsIn = (text: string): Span[] => {
  const wholes = new Set(wholeCellsIn(text).map(({ offset }) => offset));
  const starts = [...text.matchAll(CELL_START)].map(({ index }) => index);
  return starts.flatMap((offset, n) => (wholes.has(offset) ? [] : [{ offset, length: (starts[n + 1] ?? text.length) - offset }]));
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
      } else if (/^\}[\s,]*\{\s*$/.test(rest) && start !== undefined) {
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
