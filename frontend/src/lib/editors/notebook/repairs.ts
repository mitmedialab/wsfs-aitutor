/**
 * What a notebook writes to put its text right once settling's deletions
 * are not enough -- each made the same way by every client reading the
 * same text, so that two made at once are one collision, settled like any
 * other.
 *
 * `settle` runs the judge (`judge.ts`), then these: a comma between two
 * whole lines, or two whole cells; a cell's lines that lost their quotes or a
 * comma, written again from what is there; the fields every cell and the
 * notebook itself must have. None writes a cell again from what this browser last read:
 * what is still broken then may be what somebody is typing, and is theirs.
 * `NotebookText` (`model.ts`) lends them what they need (`RepairContext`).
 */
import type * as Y from "yjs";

import { compile, targetOf } from "../../json/compile";
import { project, type Json, type Span } from "../../json/parse";
import { overlaps, settlement } from "../../json/settle";
import type { Crossings } from "../../json/crossings";
import { conflictsIn, forksIn, straysIn, write } from "../../json/shared";
import { idFrom, render, unitOf, walkCells, type Look } from "./nbformat";
import { brokenCellsIn, cellSpans, sourceOf, wholeCellsIn } from "./damage";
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
  const edits = settlement(
    context.text,
    notebookJudge(look.projection, look.cellsNode, cellSpans(look.text)),
    crossings,
  );
  if (edits.length > 0) {
    write(context.text, edits, context.origin);
    context.reportWrite();
    return;
  }
  if (!crossings.any) return void complete(look, context);
  if (!separate(look, context) && !quoteLines(look, context)) complete(look, context);
};

/**
 * A cell that doesn't read for its list of lines alone, though every line can
 * still be told (`sourceOf`): one person erased the last character of a line,
 * and its quotes, while another typed in it (`[bc]`), or two lines lost the
 * comma between them. The list is written again from what is in it, so nothing
 * goes. Every client writes the same list in the same place, and two at once
 * are one value written twice, settled on the next read. Only where people's
 * edits met: a cell that one person is typing by hand is theirs to finish.
 */
const quoteLines = (look: Look, context: RepairContext): boolean => {
  if (look.projection.problems.length === 0) return false;
  const rewrites = brokenCellsIn(look.text).flatMap((cell) => {
    const raw = look.text.slice(cell.offset, end(cell));
    const list = sourceOf(raw);
    if (list === undefined) return [];
    const content = render(list.lines, unitOf(look.text), 3);
    if (wholeCellsIn(raw.slice(0, list.offset) + content + raw.slice(end(list)))[0]?.offset !== 0) return [];
    return [{ offset: cell.offset + list.offset, length: list.length, content }];
  });
  if (rewrites.length === 0) return false;
  const meetings: Span[] = [...conflictsIn(context.text), ...forksIn(context.text), ...straysIn(context.text)];
  const edits = rewrites.filter((one) => meetings.some((met) => overlaps(met, one)));
  if (edits.length === 0) return false;
  context.text.doc!.transact(() => {
    for (const { offset, length, content } of edits.reverse()) {
      context.text.insert(offset, content);
      context.text.delete(offset + content.length, length);
    }
  }, context.origin);
  context.reportWrite();
  return true;
};

/**
 * A CELL MISSING WHAT EVERY CELL HAS -- no id, no kind -- is what a
 * settling leaves when it had to cut a cell's other fields away with the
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
 * Two whole cells with no comma between them -- an insertion's own comma
 * taken by a removal beside it -- get one, typed after the first cell's
 * closing brace. Not deletion-only: every client types the same comma in
 * the same place, and the copies are two commas in one gap, which the
 * next round takes back to one (`danglingIn`).
 */
const separate = (look: Look, context: RepairContext): boolean => {
  if (look.projection.problems.length === 0) return false;
  const missingCommas = wholeCellsIn(look.text).flatMap((cell, n, all) =>
    n + 1 < all.length && /^\s*$/.test(look.text.slice(end(cell), all[n + 1].offset)) ? [end(cell)] : [],
  );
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
