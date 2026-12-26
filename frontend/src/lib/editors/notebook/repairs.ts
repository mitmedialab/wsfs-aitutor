/**
 * What a notebook writes to put its text right once settling's deletions
 * are not enough -- each made the same way by every client reading the
 * same text, so that two made at once are one collision, settled like any
 * other.
 *
 * `settle` runs the judge (`judge.ts`), then these: a comma between two
 * whole lines, or two whole cells; a damaged cell, or the whole list,
 * written out again from the last clean reading; the fields every cell and
 * the notebook itself must have. And `restoreCells`, which
 * `NotebookText.repair` uses when the list of cells is gone. `NotebookText`
 * (`model.ts`) lends them what it last read (`RepairContext`).
 */
import type * as Y from "yjs";

import { compile, targetOf } from "../../json/compile";
import { project, type Json, type Span } from "../../json/parse";
import { overlaps, settlement, within } from "../../json/settle";
import type { Crossings } from "../../json/crossings";
import { conflictsIn, forksIn, straysIn, write } from "../../json/shared";
import { idFrom, parsesAsCell, render, unitOf, walkCells, type Cell, type Look } from "./nbformat";
import { cellSpans, cellsSpan, mendCells, sourceOf } from "./damage";
import { notebookJudge } from "./judge";

const end = (span: Span) => span.offset + span.length;

/** What the repairs read of a notebook, and write through: `NotebookText`'s own, lent to them for one round. */
export type RepairContext = {
  /** The file's shared text. */
  text: Y.Text;
  /** What reached this copy from somebody who had not heard what was done there: only then is there anything to settle. */
  crossings: Crossings;
  /** Whose writes the repairs are: read back, and settled again, like anybody else's. */
  origin: object;
  /** Called after every write, so the file gets stored. */
  reportWrite: () => void;
  /** Each cell's whole JSON value, by id, as last read whole: what a damaged cell is written out as. */
  lastValue: ReadonlyMap<string, unknown>;
  /** Every cell as the notebook shows it now, a held one as it last was. */
  cells: readonly Cell[];
  /** The notebook's own metadata as it last read cleanly: what `complete` writes back if it goes. */
  metadata: Json;
};

/**
 * Settle what people did at once, the same way every client does: the
 * judge's deletions (`judge.ts`) first, and when there are none, the first
 * of the repairs below that has something to do.
 *
 * Where nothing crossed, what is unfinished is its author's to finish: only the
 * fields that every cell must have are put in, once it reads.
 */
export const settle = (look: Look, context: RepairContext): void => {
  if (look.status === "empty") return;
  const { crossings } = context;
  if (!crossings.isOpen) return void complete(look, context);
  if (crossings.any && joinLines(look, context)) return;
  const spans = cellSpans(look.text);
  const edits = settlement(
    context.text,
    notebookJudge(look.projection, look.cellsNode, spans),
    crossings,
  );
  if (edits.length > 0) {
    write(context.text, edits, context.origin);
    context.reportWrite();
    return;
  }
  if (!crossings.any) return void complete(look, context);
  const hasWritten =
    separate(look, spans, context) || rewriteDamaged(look, spans, context) || rewriteCells(look, context) || complete(look, context);
  if (!hasWritten && look.projection.problems.length === 0) crossings.noteSettled();
};

/**
 * A CELL MISSING WHAT EVERY CELL HAS -- no id, no kind -- is what a
 * repair leaves when it had to cut a cell's other fields away with the
 * damage around them: a cell with only its source, which this notebook
 * could not even show (it knows cells by id). It gets them back: an id
 * made from its own text, `code`, `{}` metadata, and for code no outputs
 * and no run count. Only in a file that parses, one key at a time.
 *
 * Not deletion-only, like `separate`'s comma: every client reading the
 * same text types the same key in the same place, and two that type it at
 * once are one value written twice -- settled on the next read like any
 * other; two that read different text give different ids, and a key
 * added twice is settled the same way.
 */
const complete = (look: Look, context: RepairContext): boolean => {
  if (look.projection.problems.length > 0) return false;
  const existingIds = new Set(
    (look.cellsNode?.children ?? []).flatMap((cell) =>
      cell.children.filter((child) => child.key?.name === "id" && child.kind === "string").map((child) => child.value as string),
    ),
  );
  for (const cell of look.cellsNode?.children ?? []) {
    if (cell.kind !== "object" || !cell.intact) continue;
    const has = (key: string) => cell.children.some((child) => child.key?.name === key);
    const kind = cell.children.find((child) => child.key?.name === "cell_type")?.value;
    const code = kind === undefined || kind === "code";
    const missingFields: [string, Json][] = [];
    if (!has("id")) {
      let id = idFrom(look.text.slice(cell.offset, end(cell)));
      while (existingIds.has(id)) id = idFrom(`${id}+`);
      missingFields.push(["id", id]);
    }
    if (!has("cell_type")) missingFields.push(["cell_type", "code"]);
    if (!has("metadata")) missingFields.push(["metadata", {}]);
    if (!has("source")) missingFields.push(["source", []]);
    if (code && !has("outputs")) missingFields.push(["outputs", []]);
    if (code && !has("execution_count")) missingFields.push(["execution_count", null]);
    if (missingFields.length === 0) continue;
    let hasWritten = false;
    context.text.doc!.transact(() => {
      // Each key against the text the last one left: the cell starts where it did.
      for (const [key, value] of missingFields) {
        const now = context.text.toString();
        const node = [...(project(now).root ? walkCells(project(now)) : [])].find((one) => one.offset === cell.offset);
        if (!node) break;
        const compilation = compile(now, { op: "add", target: targetOf(node), key, value });
        if (!compilation.ok) break;
        write(context.text, compilation.edits, context.origin);
        hasWritten = true;
      }
    }, context.origin);
    if (!hasWritten) continue;
    context.reportWrite();
    return true;
  }
  /*
   * The same for the notebook: its metadata and format, taken with the
   * end of the file by a removal at the list's end beside another --
   * `{"cells": [...]}` reads, and Jupyter will not open it.
   */
  const root = look.projection.root;
  if (root?.kind !== "object" || look.cellsNode === undefined) return false;
  const top: [string, Json][] = [
    ["metadata", context.metadata],
    ["nbformat", 4],
    ["nbformat_minor", 5],
  ];
  const missingKey = top.find(([key]) => !root.children.some((child) => child.key?.name === key));
  if (missingKey === undefined) return false;
  const compilation = compile(look.text, { op: "add", target: targetOf(root), key: missingKey[0], value: missingKey[1] });
  if (!compilation.ok) return false;
  write(context.text, compilation.edits, context.origin);
  context.reportWrite();
  return true;
};

/**
 * THE VERY LAST RESORT: the list of cells is still broken, every rule
 * has had its say, and more than one person's edits are in it -- pieces
 * of two cells interleaved, which no deletion can take apart. The list is
 * written out whole as this notebook shows it now: every cell that reads,
 * and a held one as it last was. Clients doing this at once write
 * different lists in the same place, one collision of two whole values,
 * settled on the next read like any other.
 */
const rewriteCells = (look: Look, context: RepairContext): boolean => {
  if (look.projection.problems.length === 0 || context.cells.length === 0)
    return false;
  const span = cellsSpan(look.text);
  if (span === undefined) return false;
  if (
    !look.projection.problems.some((problem) =>
      within({ offset: problem.offset, length: 0 }, span),
    )
  )
    return false;
  const signs: Span[] = [
    ...conflictsIn(context.text),
    ...forksIn(context.text),
    ...straysIn(context.text),
  ];
  if (!signs.some((sign) => overlaps(sign, span))) return false;
  const values = context.cells
    .map((cell) => context.lastValue.get(cell.id))
    .filter((value) => value !== undefined);
  if (values.length === 0) return false;
  const unit = unitOf(look.text);
  const json = render(values, unit, 1);
  context.text.doc!.transact(() => {
    context.text.insert(span.offset, json);
    context.text.delete(span.offset + json.length, span.length);
  }, context.origin);
  context.reportWrite();
  return true;
};

/**
 * Two whole cells with no comma between them -- an insertion's own comma
 * taken by a removal beside it -- get one, typed after the first cell's
 * closing brace. Not deletion-only: every client types the same comma in
 * the same place, and the copies are two commas in one gap, which the
 * next round takes back to one (`danglingIn`).
 */
const separate = (look: Look, spans: Span[] | undefined, context: RepairContext): boolean => {
  if (spans === undefined || look.projection.problems.length === 0)
    return false;
  const missingCommas: number[] = [];
  for (let n = 1; n < spans.length; n++) {
    const gap = look.text.slice(end(spans[n - 1]), spans[n].offset);
    if (!/^\s*$/.test(gap)) continue;
    const raw = (span: Span) => look.text.slice(span.offset, end(span));
    if (parsesAsCell(raw(spans[n - 1])) && parsesAsCell(raw(spans[n])))
      missingCommas.push(end(spans[n - 1]));
  }
  if (missingCommas.length === 0) return false;
  context.text.doc!.transact(() => {
    for (const offset of missingCommas.sort((a, b) => b - a))
      context.text.insert(offset, ",");
  }, context.origin);
  context.reportWrite();
  return true;
};

/**
 * Two whole lines of a cell's source with nothing but space between them
 * get their comma back -- before settling, which would read them as two
 * values written at once and keep one. They are two lines: one person
 * joined them while another typed at the join, and both kept is what
 * everybody meant. An insertion, like `separate`'s, made the same by
 * every client reading the same text; two made at once are two commas,
 * which settling takes back to one.
 */
const joinLines = (look: Look, context: RepairContext): boolean => {
  if (look.projection.problems.length === 0) return false;
  const missingCommas: number[] = [];
  const extra: Span[] = [];
  for (const cell of look.cellsNode?.children ?? []) {
    const source = cell.children.find((child) => child.key?.name === "source");
    if (source?.kind !== "array") continue;
    source.children.forEach((line, n) => {
      const next = source.children[n + 1];
      if (next === undefined || line.kind !== "string" || next.kind !== "string" || !line.intact || !next.intact) return;
      const gap = look.text.slice(end(line), next.offset);
      // The same line twice is one line written by two clients at once: settling keeps one.
      if (/^\s+$/.test(gap) && line.value !== next.value) missingCommas.push(end(line));
      // Two clients' commas at once: the first stays, the others go -- deletions, the same on every client.
      else if (/^\s*,[\s,]*,[\s,]*$/.test(gap))
        [...gap.matchAll(/,/g)].slice(1).forEach((comma) => extra.push({ offset: end(line) + comma.index!, length: 1 }));
    });
  }
  if (missingCommas.length === 0 && extra.length === 0) return false;
  context.text.doc!.transact(() => {
    const edits = [
      ...missingCommas.map((offset) => ({ offset, length: 0, content: "," })),
      ...extra.map((span) => ({ ...span, content: "" })),
    ].sort((a, b) => b.offset - a.offset);
    for (const edit of edits)
      if (edit.length > 0) context.text.delete(edit.offset, edit.length);
      else context.text.insert(edit.offset, edit.content);
  }, context.origin);
  context.reportWrite();
  return true;
};

/**
 * THE LAST RESORT, as on a board: a cell that still does not parse once
 * every rule has had its say, with signs of more than one person in it, is
 * written out whole again as this client last read it. Every client
 * writes the same cell in the same place, so their copies are one
 * conflict of whole values, settled on the next read like any other.
 *
 * A cell broken by one person typing into its text has no such signs, and
 * is left to them -- held, until they finish.
 */
const rewriteDamaged = (look: Look, spans: Span[] | undefined, context: RepairContext): boolean => {
  if (spans === undefined || look.projection.problems.length === 0)
    return false;
  const damagedCells = spans
    .map((span) => ({ span, raw: look.text.slice(span.offset, end(span)) }))
    .filter(({ raw }) => !parsesAsCell(raw))
    .map((one) => ({
      ...one,
      id: /"id"\s*:\s*"([^"\\]+)"/.exec(one.raw)?.[1],
    }))
    .filter((one) => one.id !== undefined && context.lastValue.has(one.id));
  if (damagedCells.length === 0) return false;
  const signs: Span[] = [
    ...conflictsIn(context.text),
    ...forksIn(context.text),
    ...straysIn(context.text),
  ];
  const rewrites = damagedCells.filter(({ span }) =>
    signs.some((sign) => overlaps(sign, span)),
  );
  if (rewrites.length === 0) return false;
  const unit = unitOf(look.text);
  context.text.doc!.transact(() => {
    for (const { span, id } of [...rewrites].sort(
      (x, y) => y.span.offset - x.span.offset,
    )) {
      const last = context.lastValue.get(id!) as Record<string, unknown>;
      const source = sourceOf(look.text.slice(span.offset, end(span)));
      const json = render(source === undefined ? last : { ...last, source }, unit, 2);
      context.text.insert(span.offset, json);
      context.text.delete(span.offset + json.length, span.length);
    }
  }, context.origin);
  context.reportWrite();
  return true;
};

/**
 * The list of cells written back in place of whatever is left of it, from
 * the key's colon to the next top-level key -- `last`, the cells as they
 * last read cleanly, mended with every cell that still reads whole in that
 * stretch (`mendCells`). Only if the text then reads cleanly. True if it
 * wrote. `NotebookText.repair` decides when (its doc says why).
 */
export const restoreCells = (look: Look, last: unknown[], context: RepairContext): boolean => {
  const root = look.projection.root;
  const where =
    look.cellsNode ??
    (root?.kind === "object" ? root.children.find((child) => child.key?.name === "cells") : undefined);
  if (where === undefined) return false;
  /*
   * Not only where people collided, unlike a deck's last resort: a wiped
   * list leaves no sign of the collision that wiped it. The cost is that a
   * person who empties the list in the text and stops for three seconds
   * gets the cells back -- rare (cells are edited as cells), and more an
   * undo than a loss.
   */
  /**
   * Everything from the key's colon to the next top-level key: a wiped
   * list leaves its old cells strewn after the empty value (`"cells": ,
   * {...}, {...}[ ... ]`), and only the whole stretch can be put right.
   */
  const unit = unitOf(look.text);
  const text = look.text;
  const colon = text.indexOf(":", where.key ? where.key.offset + where.key.length : where.offset);
  if (colon < 0) return false;
  /**
   * Where the next top-level key begins. By Jupyter's layout first -- a
   * key one indent in, on a line of its own -- because damage this bad can
   * read as closing the whole document early, and then the parse knows
   * no next key; by the parse only when there is no layout to go by (a
   * stranded cell's keys can read one level up, `"metadata"` among them).
   */
  const byLayout =
    unit === ""
      ? undefined
      : (() => {
          const key = new RegExp(`\\n${unit.replace(/\t/g, "\\t")}"(?:metadata|nbformat|nbformat_minor)"\\s*:`, "g");
          key.lastIndex = colon;
          const match = key.exec(text);
          return match ? match.index + 1 : undefined;
        })();
  const next =
    unit !== ""
      ? byLayout
      : (root?.children ?? [])
          .filter((child) => ["metadata", "nbformat", "nbformat_minor"].includes(child.key?.name ?? ""))
          .map((child) => (child.property ?? child).offset)
          .filter((offset) => offset > where.offset)
          .sort((x, y) => x - y)[0];
  const from = colon + 1;
  /**
   * The whole file's closing brace, by layout: the one line `}` at the
   * edge, after every key. The parse can end the file early.
   */
  const edge = unit === "" ? -1 : text.indexOf("\n}", next ?? from);
  const to = next ?? (edge >= 0 ? edge + 1 : root ? root.offset + root.length - 1 : text.length);
  /*
   * A list that reads, with nothing after it but the comma before the
   * next key, is not this repair's: the damage is elsewhere. With whole
   * cells stranded after its `]` -- a cell added or moved at the list's
   * end while somebody else rewrote the end -- it is: settling keeps
   * them (they are cells), and nothing else puts them back in.
   */
  /*
   * Cells after the whole file's closing brace -- the same, at the very
   * end -- are taken back into the list, and the file ends at that brace.
   */
  const trailingStart = edge >= 0 && !/^\s*$/.test(text.slice(edge + 2)) ? edge + 2 : text.length;
  const list = look.cellsNode;
  if (list && !list.broken && list.intact && trailingStart === text.length && /^\s*,?\s*$/.test(text.slice(list.offset + list.length, to)))
    return false;
  const values = mendCells(text, [[from, to], [trailingStart, text.length]], last);
  const json = render(values, unit, 1);
  const tail = next === undefined ? "\n" : `,\n${unit === "" ? " " : unit}`;
  const ending = trailingStart === text.length ? "" : "\n";
  for (const content of [` ${json}${tail}`, `${json}${tail}`]) {
    const after = text.slice(0, from) + content + text.slice(to, trailingStart) + ending;
    const projection = project(after, "json");
    if (projection.root === undefined || projection.problems.length > 0) continue;
    context.text.doc!.transact(() => {
      if (trailingStart < text.length) context.text.delete(trailingStart, text.length - trailingStart);
      if (ending) context.text.insert(trailingStart, ending);
      context.text.insert(from, content);
      context.text.delete(from + content.length, to - from);
    }, context.origin);
    context.reportWrite();
    return true;
  }
  return false;
};
