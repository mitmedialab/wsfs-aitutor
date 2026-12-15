/**
 * A Jupyter notebook, kept as its own JSON TEXT in the file's shared
 * `Y.Text` -- the file is exactly what Jupyter would save, and anybody can
 * open it as text beside the notebook and edit it there.
 *
 * The same design as a whiteboard (`whiteboard/text-records.ts`) and a JSON
 * file's tree (`json/structured.ts`): the text is the one truth, the
 * notebook is a view of it, and every write is an edit of the text.
 *
 * WHAT IS TEXT. A cell's `source` is typed into: every keystroke in a cell
 * is written as that keystroke, into the cell's lines, so two people typing
 * in one cell at once both keep what they typed -- as in any text editor.
 * Pressing Enter splits one line's string in two, which is still typing:
 * `source` as a whole is one text (`NOTEBOOK`). Everything else -- a cell's
 * kind, its outputs, its run count, its metadata -- is written whole, a
 * token at a time, and when two people change one of them at once, one of
 * them wins (`json/settle.ts`).
 *
 * WHAT IS READ. The whole file is parsed on every change (a notebook is
 * small next to a board of pen strokes), fault-tolerantly, so a cell whose
 * text is broken -- somebody halfway through editing it as text -- is HELD:
 * shown as it last was, and not written to, until it parses.
 */
import type * as Y from "yjs";

import { compile, jsonTextEdit, targetOf, type Edit } from "../json/compile";
import { rebase } from "../json/document";
import {
  formatOf,
  project,
  valueOf,
  type Json,
  type Node,
  type Projection,
  type Span,
} from "../json/parse";
import {
  disjoint,
  documentJudge,
  overlaps,
  settlement,
  within,
  type Judge,
  type Policy,
} from "../json/settle";
import {
  conflictsIn,
  forksIn,
  looksLikeEntry,
  strandedIn,
  write,
} from "../json/shared";
import { entryEdits, type Entry } from "../whiteboard/text-records";
import { Moves } from "../json/moves";

/** One cell, as the notebook shows it. */
export type Cell = {
  /** The cell's `id` in the file (nbformat 4.5): what every operation names it by. */
  id: string;
  /** Its `cell_type`. */
  kind: "code" | "markdown" | "raw";
  /** Its source, the file's lines joined: text, merged character by character. */
  source: string;
  /** Jupyter's own output objects, as the kernel makes them. */
  outputs: Output[];
  /** Its `execution_count`: `null` before it has run, and for a cell that is not code. */
  count: number | null;
  /**
   * Which kernel made its outputs -- every browser runs its own, so outputs
   * in the shared file may come from a kernel that is not this one, and
   * what that run defined is not defined here. Kept in the cell's metadata
   * under `wsfs`; undefined for a cell run elsewhere (Jupyter) or not at all.
   */
  ran?: Ran;
  /** Its text is broken: shown as it last was, and not written to. */
  held: boolean;
};

/** One of a cell's outputs, as nbformat has it: `stream`, `display_data`, `execute_result` or `error`. */
export type Output = { output_type: string; [key: string]: unknown };

/** A run's mark: the kernel it ran in, and when. */
export type Ran = { kernel: string; at: string };

/** Whether the file reads as a notebook, and what is wrong with its text. */
export type Reading = {
  /** `empty`: nothing written yet. `not-a-notebook`: text with no list of cells. */
  status: "empty" | "notebook" | "not-a-notebook";
  /** Where the text does not parse, by offset and line, in the parser's words. */
  problems: { offset: number; line: number; message: string }[];
};

/** How a {@link NotebookText} writes, and when it reads. */
export type Options = {
  /** Called after every write, so the file gets stored. */
  wrote?: () => void;
  /** Write nothing, settle nothing: every change is ignored (`ReadOnly`). */
  readonly?: boolean;
  /** When to read what somebody else changed. Default: a microtask. */
  schedule?: (callback: () => void) => void;
};

/**
 * What in a notebook is text: a cell's `source`, kept as lines -- each line
 * a string, and the list of them one text -- or, as some tools write it,
 * one string.
 */
export const NOTEBOOK: Policy = {
  text: (path, kind) =>
    path.length >= 3 &&
    path[0] === "cells" &&
    typeof path[1] === "number" &&
    path[2] === "source" &&
    (kind === "array" ? path.length === 3 : path.length <= 4),
};

const end = (span: Span) => span.offset + span.length;

/** A cell's source, its lines joined; undefined when it has none that reads. */
const sourceIn = (cell: Node): string | undefined => {
  const node = cell.children.find((child) => child.key?.name === "source");
  const value = node && valueOf(node);
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.every((line) => typeof line === "string") ? value.join("") : undefined;
};

/** A source as Jupyter keeps it: lines, each but the last ending in its newline. */
export const linesOf = (source: string): string[] => {
  if (source === "") return [];
  const lines = source
    .split("\n")
    .map((line, n, all) => (n < all.length - 1 ? `${line}\n` : line));
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/**
 * `source` as lines, where it was `lines` before a change: the lines the
 * change is in split again (`linesOf`), the others kept as they are. For
 * lines as Jupyter keeps them, the same as `linesOf(source)`; for lines a
 * text editor or a merge left otherwise -- one not ending in its newline,
 * in the middle -- the change still touches only its own lines, rather
 * than joining the others and writing them again.
 */
export const linesAfter = (lines: string[], source: string): string[] => {
  const was = lines.join("");
  // Where the change is: what is the same at each end.
  const most = Math.min(was.length, source.length);
  let head = 0;
  while (head < most && was[head] === source[head]) head++;
  let tail = 0;
  while (tail < most - head && was[was.length - 1 - tail] === source[source.length - 1 - tail]) tail++;
  // The lines it is in: from the one it starts in to the one it ends in.
  let first = 0;
  let start = 0;
  while (first < lines.length - 1 && start + lines[first].length <= head) start += lines[first++].length;
  let last = first;
  let stop = start + (lines[first]?.length ?? 0);
  while (last < lines.length - 1 && stop < was.length - tail) stop += lines[++last].length;
  const changed = () => source.slice(start, source.length - (was.length - stop));
  // A newline taken out joins the next line to these.
  while (last < lines.length - 1 && lines[last].endsWith("\n") && !changed().endsWith("\n")) stop += lines[++last].length;
  return [...lines.slice(0, first), ...linesOf(changed()), ...lines.slice(last + 1)];
};

/** The cells of a notebook's projection. */
const walkCells = (projection: Projection): Node[] =>
  projection.root?.children.find((child) => child.key?.name === "cells")?.children ?? [];

/** A cell id made from a cell's own text: the same on every client that reads the same text. */
const idFrom = (text: string) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `c${hash.toString(36)}`;
};

const joined = (value: unknown): string =>
  Array.isArray(value)
    ? value.map((line) => (typeof line === "string" ? line : "")).join("")
    : typeof value === "string"
      ? value
      : "";

/** A cell's run mark, from its metadata, when it has a well-formed one. */
const ranIn = (metadata: unknown): { ran?: Ran } => {
  const ran = (metadata as { wsfs?: { ran?: Partial<Ran> } } | undefined)?.wsfs?.ran;
  return typeof ran?.kernel === "string"
    ? { ran: { kernel: ran.kernel, at: typeof ran.at === "string" ? ran.at : "" } }
    : {};
};

/** A new, random cell id, as nbformat 4.5 has them. */
const newId = () => Math.random().toString(36).slice(2, 10);

/** The text of an empty notebook: one empty code cell, laid out as Jupyter does. */
export const emptyNotebook = (id = newId()) =>
  JSON.stringify(
    {
      cells: [
        {
          cell_type: "code",
          execution_count: null,
          id,
          metadata: {},
          outputs: [],
          source: [],
        },
      ],
      metadata: {
        kernelspec: {
          display_name: "Python 3",
          language: "python",
          name: "python3",
        },
        language_info: { name: "python" },
      },
      nbformat: 4,
      nbformat_minor: 5,
    },
    null,
    1,
  ) + "\n";

/** A cell as Jupyter writes it, keys in its order. */
const cellJson = (kind: Cell["kind"], id: string, source: string) =>
  kind === "code"
    ? {
        cell_type: kind,
        execution_count: null,
        id,
        metadata: {},
        outputs: [],
        source: linesOf(source),
      }
    : { cell_type: kind, id, metadata: {}, source: linesOf(source) };

/**
 * `value` in the file's own layout, starting at a line indented `depth`
 * levels: Jupyter's one-space indent, or whatever the file uses.
 */
const render = (value: unknown, unit: string, depth: number) => {
  const text = JSON.stringify(value, null, unit === "" ? undefined : unit);
  return unit === "" ? text : text.split("\n").join(`\n${unit.repeat(depth)}`);
};

type Look = {
  text: string;
  projection: Projection;
  cellsNode?: Node;
  status: Reading["status"];
};

/**
 * A notebook as its file's shared text (see the top of this file): read
 * whenever the text changes, written only as edits of it.
 *
 * Every operation names a cell by id, works on the text as it is at that
 * moment, and answers false when it could not be done (the cell is gone, or
 * its text is broken and so held). A view reads {@link NotebookText.cells}
 * and {@link NotebookText.subscribe}s; call `destroy` when it goes.
 */
export class NotebookText {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly options: Options;
  /** This notebook's own writes. */
  readonly origin = { notebook: Math.random().toString(36).slice(2) };
  readonly #settling = { settling: this.origin.notebook };

  #look: Look | undefined;
  /** The text `#read` last read: read again, it would come to the same cells, and tell nobody. */
  #readLook: Look | undefined;
  /** Each cell as last read whole, by id: what a held cell is shown as. */
  #lastGood = new Map<string, Cell>();
  /** And its whole JSON value: what a damaged cell is written out as, as the last resort. */
  #lastValue = new Map<string, unknown>();
  #cells: Cell[] = [];
  #reading: Reading = { status: "empty", problems: [] };
  #scheduled = false;
  #destroyed = false;
  #listeners = new Set<() => void>();

  /**
   * READ AT ONCE, whoever changed the text, and settled on the schedule.
   * At once because a cell's editor must hold what the text holds before
   * the next keystroke in it is written: a keystroke is written as the
   * difference between what the editor had and what it has now, and an
   * editor behind the text would write somebody else's change away.
   */
  #observe = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    this.#look = undefined;
    this.#waitForQuiet();
    // Typing into the file's text in Monaco, here: stored like any write.
    if (
      transaction.local &&
      (transaction.origin as { ytext?: unknown } | null)?.ytext === this.text
    )
      this.options.wrote?.();
    this.#read();
    /**
     * Settled again after anybody's change but this notebook's own writes
     * -- its settlements included, since one can take more than one round
     * (a comma typed back in, then its duplicate taken out). Bounded, in
     * case two rounds ever undo each other.
     */
    if (transaction.origin === this.#settling) {
      if (++this.#rounds <= 6) this.#schedule();
    } else if (transaction.origin !== this.origin) {
      this.#rounds = 0;
      this.#schedule();
    }
  };
  #rounds = 0;
  /**
   * The cells as the text last read CLEANLY, with their values. Not
   * `#cells`: a list whose every cell is damaged still reads as a notebook
   * -- with no cells -- and four browsers left exactly that, and nothing to
   * write back.
   */
  #lastClean: Cell[] = [];
  #lastCleanValues = new Map<string, unknown>();
  /** The notebook's own metadata as it last read cleanly: what `#complete` writes back if it goes. */
  #lastMetadata: Json = { kernelspec: { display_name: "Python 3", language: "python", name: "python3" }, language_info: { name: "python" } };

  /** The last resort's wait: cleared by any change, so it fires only once the text has been left alone. */
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #waitForQuiet() {
    clearTimeout(this.#quiet);
    if (this.options.readonly || this.#destroyed) return;
    const seen = this.text.toString();
    /**
     * Quiet, and then a moment more that is this client's own: every client
     * holding the notebook goes quiet at once, and several rewriting the
     * same broken stretch at the same moment, each from its own view,
     * delete between them far more than any one meant to (five browsers left
     * `{"cells": }: 5}`). The first to go is heard by the rest before their
     * own moment comes, and their text is no longer what they saw.
     */
    this.#quiet = setTimeout(() => {
      if (!this.#destroyed && this.text.toString() === seen) this.repair();
    }, 3000 + Math.random() * 3000);
  }

  /**
   * THE NOTEBOOK IS NEVER LEFT WITHOUT ITS CELLS. When the text has been
   * left alone and the list of cells is gone -- `"cells": ,`, what several
   * people's last-resort rewrites of the whole list colliding has been seen
   * to leave, with five people at once -- or broken past what the rules
   * above repair, the cells this notebook last read are written back in its
   * place. Only if the text then reads cleanly; clients doing it at once
   * write the same place, one collision settled like any other. True if it
   * wrote.
   */
  repair(): boolean {
    if (this.options.readonly || this.#destroyed) return false;
    this.#look = undefined;
    const look = this.#seen();
    if (look.status === "empty") return false;
    /*
     * A file that parses is not this method's -- unless its cells are no
     * longer a list: both brackets taken at once (`"cells": {...}`), which
     * reads, as no notebook.
     */
    if (look.projection.problems.length === 0 && look.cellsNode !== undefined) return false;
    const last = this.#lastClean.map((cell) => this.#lastCleanValues.get(cell.id)).filter((value) => value !== undefined);
    if (last.length === 0) return false;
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
    const unit = this.#unit(look);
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
            const found = key.exec(text);
            return found ? found.index + 1 : undefined;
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
     * next key, is not this method's: the damage is elsewhere. With whole
     * cells stranded after its `]` -- a cell added or moved at the list's
     * end while somebody else rewrote the end -- it is: settling keeps
     * them (they are cells), and nothing else puts them back in.
     */
    /*
     * Cells after the whole file's closing brace -- the same, at the very
     * end -- are taken back into the list, and the file ends at that brace.
     */
    const trailing = edge >= 0 && !/^\s*$/.test(text.slice(edge + 2)) ? edge + 2 : text.length;
    const list = look.cellsNode;
    if (list && !list.broken && list.intact && trailing === text.length && /^\s*,?\s*$/.test(text.slice(list.offset + list.length, to)))
      return false;
    const values = mendedCells(text, [[from, to], [trailing, text.length]], last);
    const json = render(values, unit, 1);
    const tail = next === undefined ? "\n" : `,\n${unit === "" ? " " : unit}`;
    const ending = trailing === text.length ? "" : "\n";
    for (const content of [` ${json}${tail}`, `${json}${tail}`]) {
      const after = text.slice(0, from) + content + text.slice(to, trailing) + ending;
      const reads = project(after, "json");
      if (reads.root === undefined || reads.problems.length > 0) continue;
      this.text.doc!.transact(() => {
        if (trailing < text.length) this.text.delete(trailing, text.length - trailing);
        if (ending) this.text.insert(trailing, ending);
        this.text.insert(from, content);
        this.text.delete(from + content.length, to - from);
      }, this.#settling);
      this.options.wrote?.();
      return true;
    }
    return false;
  }

  constructor(text: Y.Text, options: Options = {}) {
    this.text = text;
    this.options = options;
    text.observe(this.#observe);
    this.#moves = options.readonly
      ? undefined
      : new Moves<string, { node: Node }>(text, { find: this.#find, carry: this.#carry }, { settling: () => this.#settling, wrote: options.wrote });
    this.#read();
  }

  /** Every cell, in order, as the text says now; a cell whose text is broken as it last read (`held`). */
  get cells(): Cell[] {
    this.#fresh();
    return this.#cells;
  }

  /** Whether the text is a notebook yet, and its parse problems. */
  get reading(): Reading {
    this.#fresh();
    return this.#reading;
  }

  /** Called whenever what the notebook says changed -- anybody's change, settled. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Write a new notebook, of one empty code cell, into an empty file. False if the file has anything in it. */
  begin(): boolean {
    if (this.options.readonly || this.text.toString().trim() !== "")
      return false;
    this.#write([
      { offset: 0, length: this.text.length, content: emptyNotebook() },
    ]);
    return true;
  }

  /**
   * Make a cell's source `source`, as the characters that changed: typing
   * in a cell is typing into the file. False if the cell is held or gone.
   * Give `seen`, what the cell's box showed before the keystroke, and the
   * keystroke is made on what the file says now (`rebase`), deleting none of
   * what others typed that the box had not shown yet.
   */
  setSource(id: string, typed: string, seen?: string): boolean {
    const look = this.#seen();
    const node = this.#cellNode(look, id);
    if (node === undefined || this.#isHeld(node)) return false;
    const sourceNode = node.children.find(
      (child) => child.key?.name === "source",
    );
    if (sourceNode === undefined) return false;
    const current = valueOf(sourceNode);
    const now = Array.isArray(current) ? current.join("") : current;
    const source =
      seen === undefined || typeof now !== "string"
        ? typed
        : rebase(seen, typed, now);
    const raw = look.text.slice(sourceNode.offset, end(sourceNode));
    const next = this.#sourceText(look.text, sourceNode, source);
    if (next === raw) return true;
    this.#write([jsonTextEdit(sourceNode.offset, raw, next)]);
    return true;
  }

  /**
   * `source` as the text of `sourceNode` (in `text`), in the layout its lines
   * already have. Only what changed is written: the lines the change is in
   * (`linesAfter`), as Jupyter would write them; the lines before and after
   * those, and what separates them, exactly as they are -- even where the
   * file lays its lines out unevenly (a blank line between two, an escape
   * Jupyter would not write, a line not ending in its newline). Written
   * wider, the change would delete and write again characters somebody else
   * may be typing between, or carrying over from a move.
   */
  #sourceText(text: string, sourceNode: Node, source: string): string {
    if (sourceNode.kind === "string") return JSON.stringify(source);
    const children = sourceNode.children;
    const was = children.map((child) => valueOf(child));
    const lines = was.every((line) => typeof line === "string") ? linesAfter(was as string[], source) : linesOf(source);
    if (lines.length === 0) return "[]";
    const raw = (child: Node) => text.slice(child.offset, end(child));
    const gaps = children.slice(1).map((child, n) => text.slice(end(children[n]), child.offset));
    // How many lines at each end are as they were.
    let head = 0;
    while (head < Math.min(lines.length, children.length) && valueOf(children[head]) === lines[head]) head++;
    let tail = 0;
    while (
      tail < Math.min(lines.length, children.length) - head &&
      valueOf(children[children.length - 1 - tail]) === lines[lines.length - 1 - tail]
    )
      tail++;
    /** Where a line now was before, for those as they were. */
    const shift = children.length - lines.length;
    const written = (line: string, n: number) =>
      n < head ? raw(children[n]) : n >= lines.length - tail ? raw(children[n + shift]) : JSON.stringify(line);
    /** What separates line `n` from the next: as it was after an unchanged line or before one, else like the first. */
    const separator = (n: number) =>
      (n < head ? gaps[n] : n + 1 >= lines.length - tail ? gaps[n + shift] : undefined) ??
      gaps[0] ??
      `,\n${this.#indent(sourceNode, 1)}`;
    const open =
      children.length >= 1
        ? text.slice(sourceNode.offset, children[0].offset)
        : `[\n${this.#indent(sourceNode, 1)}`;
    const close =
      children.length >= 1
        ? text.slice(end(children.at(-1)!), end(sourceNode))
        : `\n${this.#indent(sourceNode, 0)}]`;
    return open + lines.map((line, n) => written(line, n) + (n < lines.length - 1 ? separator(n) : "")).join("") + close;
  }

  /** Add a cell after `after` (or first, if undefined). Its id; `undefined` while the list of cells is broken. */
  addCell(
    after: string | undefined,
    kind: Cell["kind"] = "code",
    source = "",
  ): string | undefined {
    const look = this.#seen();
    const list = look.cellsNode;
    if (list === undefined || list.kind !== "array" || list.broken)
      return undefined;
    const id = newId();
    const unit = this.#unit(look);
    const depth = this.#depth(list) + 1;
    const cell = render(cellJson(kind, id, source), unit, depth);
    const pad = unit === "" ? " " : `\n${unit.repeat(depth)}`;
    const cells = list.children;
    if (cells.length === 0) {
      this.#write([
        {
          offset: list.offset + 1,
          length: list.length - 2,
          content: `${pad}${cell}${unit === "" ? "" : `\n${unit.repeat(depth - 1)}`}`,
        },
      ]);
      return id;
    }
    const index =
      after === undefined
        ? -1
        : cells.findIndex((one) => this.#idOf(one) === after);
    if (after !== undefined && index < 0) return undefined;
    /**
     * After the cell it follows, typed against that cell's closing brace --
     * or before the first, typed against the list's opening bracket. Each
     * brings its own comma, so two people adding cells in different places,
     * or the same place, both keep theirs.
     */
    if (index < 0)
      this.#write([
        { offset: cells[0].offset, length: 0, content: `${cell},${pad}` },
      ]);
    else
      this.#write([
        { offset: end(cells[index]), length: 0, content: `,${pad}${cell}` },
      ]);
    return id;
  }

  /**
   * Remove a cell -- with the comma BEFORE it, or after it if it is first,
   * as a board removes a record: two people removing neighbours at once
   * then take separate commas.
   */
  removeCell(id: string): boolean {
    const look = this.#seen();
    const list = look.cellsNode;
    if (list === undefined || list.broken) return false;
    const cells = list.children;
    const index = cells.findIndex((one) => this.#idOf(one) === id);
    // A notebook keeps one cell: two people adding into an empty list would
    // glue theirs together. See `KeepsOneCell`.
    if (index < 0 || cells.length === 1) return false;
    const edit: Edit =
      index > 0
        ? {
            offset: end(cells[index - 1]),
            length: end(cells[index]) - end(cells[index - 1]),
            content: "",
          }
        : {
            offset: cells[0].offset,
            length: cells[1].offset - cells[0].offset,
            content: "",
          };
    this.#write([edit]);
    return true;
  }

  /**
   * Move a cell one place up or down: the cell itself is taken out, with
   * its comma, and typed again the other side of its neighbour -- the cell
   * that moved is the one picked up, so what somebody types into its
   * neighbour meanwhile is kept where it was. What they type into the cell
   * itself goes into the copy taken out, and this client carries it into
   * the copy it wrote (`json/moves.ts`).
   */
  moveCell(id: string, by: -1 | 1): boolean {
    const look = this.#seen();
    const list = look.cellsNode;
    if (list === undefined || list.broken) return false;
    const cells = list.children;
    const index = cells.findIndex((one) => this.#idOf(one) === id);
    const other = index + by;
    if (
      index < 0 ||
      other < 0 ||
      other >= cells.length ||
      this.#isHeld(cells[index])
    )
      return false;
    const moving = cells[index];
    const own = look.text.slice(moving.offset, end(moving));
    const between = look.text.slice(end(cells[0]), cells[1].offset);
    const removal: Edit =
      index > 0
        ? {
            offset: end(cells[index - 1]),
            length: end(moving) - end(cells[index - 1]),
            content: "",
          }
        : {
            offset: moving.offset,
            length: cells[1].offset - moving.offset,
            content: "",
          };
    const neighbour = cells[other];
    const placed: Edit =
      by < 0
        ? { offset: neighbour.offset, length: 0, content: `${own}${between}` }
        : { offset: end(neighbour), length: 0, content: `${between}${own}` };
    const old = this.#moves?.remember(id, moving);
    this.#write([removal, placed]);
    if (old) this.#moves?.moved(old);
    return true;
  }

  /** Typing that was going on in a cell this client moved, carried into where it went. */
  readonly #moves: Moves<string, { node: Node }> | undefined;

  /** Where a cell this client moved is now: its one copy, or `wait` while there are two. */
  #find = (projection: Projection, id: string): { node: Node } | "wait" => {
    const root = projection.root;
    const cells = root?.kind === "object" ? root.children.find((child) => child.key?.name === "cells" && child.kind === "array") : undefined;
    const copies = (cells?.children ?? []).filter((cell) => this.#idOf(cell) === id);
    return copies.length === 1 ? { node: copies[0] } : "wait";
  };

  /**
   * The cell's source as the typing changed it, changed the same way where
   * the cell is now -- the source whole, lines joined, so a line the typing
   * split (Enter) is carried like any other keystroke.
   */
  #carry = (before: Projection, after: Projection, projection: Projection, found: { node: Node }): Edit[] => {
    const was = before.root && sourceIn(before.root);
    const typed = after.root && sourceIn(after.root);
    const target = found.node.children.find((child) => child.key?.name === "source");
    const now = sourceIn(found.node);
    if (was === undefined || typed === undefined || was === typed || target === undefined || now === undefined || this.#isHeld(found.node)) return [];
    const raw = projection.text.slice(target.offset, end(target));
    const next = this.#sourceText(projection.text, target, rebase(was, typed, now));
    return next === raw ? [] : [jsonTextEdit(target.offset, raw, next)];
  };

  /** Change what kind of cell it is. Outputs and the run count go when it stops being code (`MadeMarkdown`). */
  setKind(id: string, kind: Cell["kind"]): boolean {
    const cell = this.cells.find((one) => one.id === id);
    if (cell === undefined || cell.held || cell.kind === kind) return false;
    return this.#rewriteCell(id, (value) => {
      const next: Record<string, unknown> = { cell_type: kind };
      if (kind === "code") next.execution_count = null;
      next.id = value.id;
      next.metadata = value.metadata ?? {};
      if (kind === "code") next.outputs = [];
      next.source = value.source;
      return next;
    });
  }

  /** What running a cell made: its outputs, its run count and which kernel ran it, written whole. */
  setOutputs(id: string, outputs: Output[], count: number | null, ran?: Ran): boolean {
    // Only a code cell has outputs: one made markdown since it was run keeps none (`MadeMarkdown`).
    if (this.cells.find((one) => one.id === id)?.kind !== "code") return false;
    return this.#rewriteCell(id, (value) => {
      if (value.cell_type !== "code") return value;
      if (ran === undefined) return { ...value, execution_count: count, outputs };
      const metadata = (value.metadata ?? {}) as Record<string, unknown>;
      const ours = (metadata.wsfs ?? {}) as Record<string, unknown>;
      return {
        ...value,
        execution_count: count,
        metadata: { ...metadata, wsfs: { ...ours, ran } },
        outputs,
      };
    });
  }

  /** Read now, rather than when the schedule says -- settling first. */
  flush() {
    this.#scheduled = false;
    if (this.#destroyed) return;
    if (!this.options.readonly) this.#settle();
    this.#read();
  }

  /** Stop reading the text and telling subscribers. */
  destroy() {
    clearTimeout(this.#quiet);
    this.#destroyed = true;
    this.text.unobserve(this.#observe);
    this.#moves?.destroy();
    this.#listeners.clear();
  }

  // ── inside ─────────────────────────────────────────────────────────────────

  #write(edits: Edit[]) {
    if (this.options.readonly || edits.length === 0) return;
    write(this.text, edits, this.origin);
    this.options.wrote?.();
  }

  /**
   * One cell's value changed by `change`, written FIELD BY FIELD in the
   * file's own layout: a field removed takes its comma, a field added goes
   * where Jupyter sorts it, and a field changed is its value written whole
   * -- typed in BEFORE the old value is deleted, so that it is typed
   * against the field's colon, which is live, and not the old value, which
   * is not. Then removing the field (a cell made markdown) beats changing
   * it (a run's outputs arriving), and two people changing it at once
   * collide in one place, settled like any other two values.
   */
  #rewriteCell(
    id: string,
    change: (value: Record<string, unknown>) => Record<string, unknown>,
  ): boolean {
    if (this.options.readonly) return false;
    const look = this.#seen();
    const node = this.#cellNode(look, id);
    if (node === undefined || this.#isHeld(node)) return false;
    const value = valueOf(node) as Record<string, unknown>;
    const next = change(value);
    const unit = this.#unit(look);
    const depth = this.#depth(node) + 1;
    const fields = node.children.filter((child) => child.key !== undefined);
    const entries: Entry[] = fields.map((child) => ({
      key: child.key!.name,
      keySpan: child.key!,
      value: { offset: child.offset, length: child.length },
      property: child.property ?? child,
      intact: child.intact,
    }));
    const removing = new Set(
      Object.keys(value).filter((key) => !(key in next)),
    );
    const adding = Object.keys(next)
      .filter((key) => !(key in value))
      .map((key) => ({ key, json: render(next[key], unit, depth) }));
    const replacing: Edit[] = [];
    for (const child of fields) {
      const key = child.key!.name;
      if (
        !(key in next) ||
        JSON.stringify(valueOf(child)) === JSON.stringify(next[key])
      )
        continue;
      replacing.push({
        offset: child.offset,
        length: child.length,
        content: render(next[key], unit, depth),
      });
    }
    const structural =
      removing.size > 0 || adding.length > 0
        ? entryEdits(look.text, { span: node, entries }, removing, adding, {
            separator: `,\n${unit.repeat(depth)}`,
            colon: ": ",
            inside: `\n${unit.repeat(depth)}$\n${unit.repeat(depth - 1)}`,
          })
        : [];
    if (replacing.length === 0 && structural.length === 0) return true;
    this.text.doc!.transact(() => {
      const all = [
        ...replacing.map((edit) => ({ ...edit, replace: true })),
        ...structural.map((edit) => ({ ...edit, replace: false })),
      ];
      for (const edit of all.sort((x, y) => y.offset - x.offset)) {
        if (edit.replace) {
          this.text.insert(edit.offset, edit.content);
          this.text.delete(edit.offset + edit.content.length, edit.length);
        } else {
          if (edit.length > 0) this.text.delete(edit.offset, edit.length);
          if (edit.content) this.text.insert(edit.offset, edit.content);
        }
      }
    }, this.origin);
    this.options.wrote?.();
    return true;
  }

  #fresh() {
    if (this.#look === undefined) this.#read();
  }

  #schedule() {
    if (this.#scheduled || this.#destroyed) return;
    this.#scheduled = true;
    (this.options.schedule ?? queueMicrotask)(() => this.flush());
  }

  #seen(): Look {
    if (this.#look) return this.#look;
    const text = this.text.toString();
    const projection = project(text, "json");
    const root = projection.root;
    const cellsNode =
      root?.kind === "object"
        ? root.children.find(
            (child) => child.key?.name === "cells" && child.kind === "array",
          )
        : undefined;
    const status =
      text.trim() === "" ? "empty" : cellsNode ? "notebook" : "not-a-notebook";
    this.#look = { text, projection, cellsNode, status };
    return this.#look;
  }

  #idOf(cell: Node): string | undefined {
    const id = cell.children.find((child) => child.key?.name === "id");
    return id?.kind === "string" ? (id.value as string) : undefined;
  }

  #cellNode(look: Look, id: string) {
    return look.cellsNode?.children.find((one) => this.#idOf(one) === id);
  }

  #isHeld(cell: Node) {
    return cell.kind !== "object" || !cell.intact;
  }

  /** The file's indent unit: one space, as Jupyter writes it, unless the file says otherwise. */
  #unit(look: Look): string {
    if (!look.text.includes("\n")) return "";
    const format = formatOf(look.text);
    return format.insertSpaces ? " ".repeat(format.tabSize) : "\t";
  }

  #depth(node: Node): number {
    return node.path.length;
  }

  #indent(node: Node, extra: number) {
    return this.#unit(this.#seen()).repeat(this.#depth(node) + extra);
  }

  #read() {
    const look = this.#seen();
    if (look === this.#readLook) return;
    this.#readLook = look;
    const cells: Cell[] = [];
    const seen = new Set<string>();
    for (const node of look.cellsNode?.children ?? []) {
      const id = this.#idOf(node);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      if (this.#isHeld(node)) {
        const last = this.#lastGood.get(id);
        if (last) cells.push({ ...last, held: true });
        continue;
      }
      const value = valueOf(node) as Record<string, unknown>;
      const kind =
        value.cell_type === "markdown" || value.cell_type === "raw"
          ? value.cell_type
          : "code";
      const cell: Cell = {
        id,
        kind,
        source: joined(value.source),
        outputs: Array.isArray(value.outputs)
          ? (value.outputs as Output[])
          : [],
        count:
          typeof value.execution_count === "number"
            ? value.execution_count
            : null,
        ...ranIn(value.metadata),
        held: false,
      };
      this.#lastGood.set(id, cell);
      this.#lastValue.set(id, value);
      cells.push(cell);
    }
    const problems = look.projection.problems
      .slice(0, 5)
      .map(({ offset, line, message }) => ({ offset, line, message }));
    const changed =
      JSON.stringify(cells) !== JSON.stringify(this.#cells) ||
      look.status !== this.#reading.status ||
      JSON.stringify(problems) !== JSON.stringify(this.#reading.problems);
    if (look.status === "notebook" || this.#cells.length === 0)
      this.#cells = cells;
    // What the last resort writes back: only ever from text that read cleanly.
    if (look.status === "notebook" && look.projection.problems.length === 0) {
      this.#lastClean = cells;
      this.#lastCleanValues = new Map(cells.map((cell) => [cell.id, this.#lastValue.get(cell.id)]));
      const metadata = look.projection.root?.children.find((child) => child.key?.name === "metadata" && child.kind === "object");
      if (metadata) this.#lastMetadata = JSON.parse(look.text.slice(metadata.offset, end(metadata))) as Json;
    }
    this.#reading = { status: look.status, problems };
    if (changed) for (const listener of this.#listeners) listener();
  }

  /** Settle what people did at once, the same way every client does. */
  #settle() {
    const look = this.#seen();
    if (look.status === "empty") return;
    if (this.#joinLines(look)) return;
    const spans = cellSpans(look.text);
    const edits = settlement(
      this.text,
      notebookJudge(look.projection, look.cellsNode, spans),
    );
    if (edits.length > 0) {
      write(this.text, edits, this.#settling);
      this.options.wrote?.();
      return;
    }
    if (!this.#separate(look, spans) && !this.#rewriteDamaged(look, spans))
      if (!this.#rewriteCells(look)) this.#complete(look);
  }

  /**
   * A CELL MISSING WHAT EVERY CELL HAS -- no id, no kind -- is what a
   * repair leaves when it had to cut a cell's other fields away with the
   * damage around them: a cell with only its source, which this notebook
   * could not even show (it knows cells by id). It gets them back: an id
   * made from its own text, `code`, `{}` metadata, and for code no outputs
   * and no run count. Only in a file that parses, one key at a time.
   *
   * Not deletion-only, like `#separate`'s comma: every client reading the
   * same text types the same key in the same place, and two that type it at
   * once are one value written twice -- settled on the next read like any
   * other; two that read different text give different ids, and a key
   * added twice is settled the same way.
   */
  #complete(look: Look): boolean {
    if (look.projection.problems.length > 0) return false;
    const taken = new Set(
      (look.cellsNode?.children ?? []).flatMap((cell) =>
        cell.children.filter((child) => child.key?.name === "id" && child.kind === "string").map((child) => child.value as string),
      ),
    );
    for (const cell of look.cellsNode?.children ?? []) {
      if (cell.kind !== "object" || !cell.intact) continue;
      const has = (key: string) => cell.children.some((child) => child.key?.name === key);
      const kind = cell.children.find((child) => child.key?.name === "cell_type")?.value;
      const code = kind === undefined || kind === "code";
      const missing: [string, Json][] = [];
      if (!has("id")) {
        let id = idFrom(look.text.slice(cell.offset, end(cell)));
        while (taken.has(id)) id = idFrom(`${id}+`);
        missing.push(["id", id]);
      }
      if (!has("cell_type")) missing.push(["cell_type", "code"]);
      if (!has("metadata")) missing.push(["metadata", {}]);
      if (!has("source")) missing.push(["source", []]);
      if (code && !has("outputs")) missing.push(["outputs", []]);
      if (code && !has("execution_count")) missing.push(["execution_count", null]);
      if (missing.length === 0) continue;
      let wrote = false;
      this.text.doc!.transact(() => {
        // Each key against the text the last one left: the cell starts where it did.
        for (const [key, value] of missing) {
          const now = this.text.toString();
          const node = [...(project(now).root ? walkCells(project(now)) : [])].find((one) => one.offset === cell.offset);
          if (!node) break;
          const compiled = compile(now, { op: "add", target: targetOf(node), key, value });
          if (!compiled.ok) break;
          write(this.text, compiled.edits, this.#settling);
          wrote = true;
        }
      }, this.#settling);
      if (!wrote) continue;
      this.options.wrote?.();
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
      ["metadata", this.#lastMetadata],
      ["nbformat", 4],
      ["nbformat_minor", 5],
    ];
    const missing = top.find(([key]) => !root.children.some((child) => child.key?.name === key));
    if (missing === undefined) return false;
    const compiled = compile(look.text, { op: "add", target: targetOf(root), key: missing[0], value: missing[1] });
    if (!compiled.ok) return false;
    write(this.text, compiled.edits, this.#settling);
    this.options.wrote?.();
    return true;
  }

  /**
   * THE VERY LAST RESORT: the list of cells is still broken, every rule
   * has had its say, and more than one person's edits are in it -- pieces
   * of two cells interleaved, which no deletion can take apart. The list is
   * written out whole as this notebook shows it now: every cell that reads,
   * and a held one as it last was. Clients doing this at once write
   * different lists in the same place, one collision of two whole values,
   * settled on the next read like any other.
   */
  #rewriteCells(look: Look): boolean {
    if (look.projection.problems.length === 0 || this.#cells.length === 0)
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
      ...conflictsIn(this.text),
      ...forksIn(this.text),
      ...strandedIn(this.text),
    ];
    if (!signs.some((sign) => overlaps(sign, span))) return false;
    const values = this.#cells
      .map((cell) => this.#lastValue.get(cell.id))
      .filter((value) => value !== undefined);
    if (values.length === 0) return false;
    const unit = this.#unit(look);
    const json = render(values, unit, 1);
    this.text.doc!.transact(() => {
      this.text.insert(span.offset, json);
      this.text.delete(span.offset + json.length, span.length);
    }, this.#settling);
    this.options.wrote?.();
    return true;
  }

  /**
   * Two whole cells with no comma between them -- an insertion's own comma
   * taken by a removal beside it -- get one, typed after the first cell's
   * closing brace. Not deletion-only: every client types the same comma in
   * the same place, and the copies are two commas in one gap, which the
   * next round takes back to one (`danglingIn`).
   */
  #separate(look: Look, spans: Span[] | undefined): boolean {
    if (spans === undefined || look.projection.problems.length === 0)
      return false;
    const missing: number[] = [];
    for (let n = 1; n < spans.length; n++) {
      const gap = look.text.slice(end(spans[n - 1]), spans[n].offset);
      if (!/^\s*$/.test(gap)) continue;
      const raw = (span: Span) => look.text.slice(span.offset, end(span));
      if (parsesAsCell(raw(spans[n - 1])) && parsesAsCell(raw(spans[n])))
        missing.push(end(spans[n - 1]));
    }
    if (missing.length === 0) return false;
    this.text.doc!.transact(() => {
      for (const offset of missing.sort((a, b) => b - a))
        this.text.insert(offset, ",");
    }, this.#settling);
    this.options.wrote?.();
    return true;
  }

  /**
   * Two whole lines of a cell's source with nothing but space between them
   * get their comma back -- before settling, which would read them as two
   * values written at once and keep one. They are two lines: one person
   * joined them while another typed at the join, and both kept is what
   * everybody meant. An insertion, like `#separate`'s, made the same by
   * every client reading the same text; two made at once are two commas,
   * which settling takes back to one.
   */
  #joinLines(look: Look): boolean {
    if (look.projection.problems.length === 0) return false;
    const missing: number[] = [];
    const extra: Span[] = [];
    for (const cell of look.cellsNode?.children ?? []) {
      const source = cell.children.find((child) => child.key?.name === "source");
      if (source?.kind !== "array") continue;
      source.children.forEach((line, n) => {
        const next = source.children[n + 1];
        if (next === undefined || line.kind !== "string" || next.kind !== "string" || !line.intact || !next.intact) return;
        const gap = look.text.slice(end(line), next.offset);
        // The same line twice is one line written by two clients at once: settling keeps one.
        if (/^\s+$/.test(gap) && line.value !== next.value) missing.push(end(line));
        // Two clients' commas at once: the first stays, the others go -- deletions, the same on every client.
        else if (/^\s*,[\s,]*,[\s,]*$/.test(gap))
          [...gap.matchAll(/,/g)].slice(1).forEach((comma) => extra.push({ offset: end(line) + comma.index!, length: 1 }));
      });
    }
    if (missing.length === 0 && extra.length === 0) return false;
    this.text.doc!.transact(() => {
      const edits = [
        ...missing.map((offset) => ({ offset, length: 0, content: "," })),
        ...extra.map((span) => ({ ...span, content: "" })),
      ].sort((a, b) => b.offset - a.offset);
      for (const edit of edits)
        if (edit.length > 0) this.text.delete(edit.offset, edit.length);
        else this.text.insert(edit.offset, edit.content);
    }, this.#settling);
    this.options.wrote?.();
    return true;
  }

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
  #rewriteDamaged(look: Look, spans: Span[] | undefined): boolean {
    if (spans === undefined || look.projection.problems.length === 0)
      return false;
    const damaged = spans
      .map((span) => ({ span, raw: look.text.slice(span.offset, end(span)) }))
      .filter(({ raw }) => !parsesAsCell(raw))
      .map((one) => ({
        ...one,
        id: /"id"\s*:\s*"([^"\\]+)"/.exec(one.raw)?.[1],
      }))
      .filter((one) => one.id !== undefined && this.#lastValue.has(one.id));
    if (damaged.length === 0) return false;
    const signs: Span[] = [
      ...conflictsIn(this.text),
      ...forksIn(this.text),
      ...strandedIn(this.text),
    ];
    const rewrites = damaged.filter(({ span }) =>
      signs.some((sign) => overlaps(sign, span)),
    );
    if (rewrites.length === 0) return false;
    const unit = this.#unit(look);
    this.text.doc!.transact(() => {
      for (const { span, id } of [...rewrites].sort(
        (x, y) => y.span.offset - x.span.offset,
      )) {
        const last = this.#lastValue.get(id!) as Record<string, unknown>;
        const source = sourceOf(look.text.slice(span.offset, end(span)));
        const json = render(source === undefined ? last : { ...last, source }, unit, 2);
        this.text.insert(span.offset, json);
        this.text.delete(span.offset + json.length, span.length);
      }
    }, this.#settling);
    this.options.wrote?.();
    return true;
  }
}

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

/** Whether `stray` is wholly inside one line of some cell's source -- a string that reads whole. */
const inLine = (cells: Node | undefined, stray: Span) =>
  (cells?.children ?? []).some((cell) => {
    const source = cell.children.find((child) => child.key?.name === "source");
    return (source?.kind === "array" ? source.children : source ? [source] : []).some(
      (line) => line.kind === "string" && line.intact && stray.offset > line.offset && end(stray) < end(line),
    );
  });

/** Whether `stray` is inside `cell`'s list of lines, and that list reads as lines (`sourceOf`). */
const inSource = (text: string, cell: Span, stray: Span) => {
  const raw = text.slice(cell.offset, end(cell));
  const opening = /"source"\s*:\s*\[/.exec(raw);
  if (opening === null || sourceOf(raw) === undefined) return false;
  const from = cell.offset + opening.index + opening[0].length;
  const close = text.indexOf("]", from);
  return stray.offset >= from && close >= 0 && end(stray) <= close;
};

/**
 * The list of cells -- from `[` to `]` -- read from the LAYOUT: the line
 * that opens it, and the line one level in from the file's edge that
 * closes it before the notebook's metadata. Undefined when not laid out so.
 */
const cellsSpan = (text: string): Span | undefined => {
  const opening = /^([ \t]*)"cells"\s*:\s*\[/m.exec(text);
  if (opening === null) return undefined;
  const from = opening.index + opening[0].length - 1;
  const closing = new RegExp(`^${opening[1]}\\],?[ \\t]*$`, "gm");
  closing.lastIndex = from;
  let last: RegExpExecArray | null = null;
  for (
    let found = closing.exec(text);
    found !== null;
    found = closing.exec(text)
  ) {
    last = found;
    // The first closing line followed by the notebook's own fields.
    if (
      /^\s*"(metadata|nbformat|nbformat_minor)"/.test(
        text.slice(found.index + found[0].length + 1),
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
 * The cells to write back over a broken list, as `json/document`'s `mended`
 * does for a deck: every cell that still reads whole somewhere in the
 * stretch (`from` to `to`) as it reads NOW, typing since the last clean
 * reading and all; every other cell as it last read cleanly, after the one
 * before it, if its id is still anywhere in the text. A cell whose id is
 * gone was removed, and stays removed.
 */
const mendedCells = (text: string, stretches: [from: number, to: number][], last: unknown[]): unknown[] => {
  const idOf = (value: unknown) =>
    value !== null && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : undefined;
  const out: unknown[] = [];
  const placed = new Set<string>();
  for (const [from, to] of stretches)
    for (let at = text.indexOf("{", from); at >= 0 && at < to; ) {
      const close = closingBrace(text, at);
      if (close !== undefined && close < to && parsesAsCell(text.slice(at, close + 1))) {
        const value = JSON.parse(text.slice(at, close + 1)) as unknown;
        const id = idOf(value)!;
        if (!placed.has(id)) {
          out.push(value);
          placed.add(id);
        }
        at = text.indexOf("{", close + 1);
        continue;
      }
      at = text.indexOf("{", at + 1);
    }
  last.forEach((cell, index) => {
    const id = idOf(cell);
    if (id === undefined || placed.has(id) || !text.includes(JSON.stringify(id))) return;
    const after = last.slice(0, index).map(idOf).findLast((one) => one !== undefined && placed.has(one));
    out.splice(after === undefined ? 0 : out.findIndex((one) => idOf(one) === after) + 1, 0, cell);
    placed.add(id);
  });
  return out;
};

/** The id of the cell `raw` is, read as JSON; undefined when it is not one (no id, no kind). */
const cellIdIn = (raw: string): string | undefined => {
  try {
    const value = JSON.parse(raw) as {
      id?: unknown;
      cell_type?: unknown;
    } | null;
    return typeof value === "object" &&
      value !== null &&
      typeof value.id === "string" &&
      typeof value.cell_type === "string"
      ? value.id
      : undefined;
  } catch {
    return undefined;
  }
};

const parsesAsCell = (raw: string) => cellIdIn(raw) !== undefined;

/**
 * Each cell's span, read from the file's LAYOUT -- a cell's braces on lines
 * of their own, one level in from the list, as Jupyter and this notebook
 * write them -- rather than from the parse, which lets a cell missing its
 * closing brace swallow the cells after it. Undefined when the file is not
 * laid out like that.
 */
export const cellSpans = (text: string): Span[] | undefined => {
  const opening = /^([ \t]*)"cells"\s*:\s*\[[ \t]*$/m.exec(text);
  if (opening === null) return undefined;
  let at = opening.index + opening[0].length + 1;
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

/**
 * The plain JSON rules with the notebook's text (`NOTEBOOK`), and one repair
 * a list of cells can take that a hand-written list cannot: a comma left
 * before the closing bracket, when the last two cells were removed at once.
 * Nobody types a list of cells by hand, so nobody's typing is taken.
 */
export const notebookJudge = (
  projection: Projection,
  cells: Node | undefined,
  spans?: Span[],
): Judge => {
  const plain = documentJudge(projection, NOTEBOOK);
  const text = projection.text;
  /**
   * The same cell twice -- two people moving it at once, each typing it
   * again in its new place -- and one of them goes: the higher client's
   * copy stays, as for any value two people wrote at once.
   */
  const twice: Span[] = [];
  const ids = new Map<string, Node>();
  for (const cell of cells?.children ?? []) {
    const id = cell.children.find((child) => child.key?.name === "id");
    if (id?.kind !== "string") continue;
    const first = ids.get(id.value as string);
    if (first) twice.push(first, cell);
    else ids.set(id.value as string, cell);
  }
  /** Where the cells are: by layout when it says, otherwise by the parse. */
  const units: Span[] =
    spans ??
    (cells?.children ?? []).map((cell) => ({
      offset: cell.offset,
      length: cell.length,
    }));
  const whole = (span: Span) =>
    parsesAsCell(text.slice(span.offset, end(span)));
  const clean = projection.problems.length === 0;
  return {
    ...plain,
    /**
     * As in any document, and the same cell twice matters. Not insertions
     * at once inside a cell's list of lines that reads as lines -- typing,
     * and Enter, in one line by two people -- however broken the cell is
     * elsewhere (two outputs for one run, `][`): the shared rule reads a
     * list as text only where the parse finds it intact, which a break
     * earlier in the cell can stop, and then kept one person's typing and
     * deleted the other's.
     */
    matters: (conflict) =>
      twice.some((cell) => overlaps(cell, conflict)) ||
      (!units.some((one) => inSource(text, one, conflict)) && plain.matters(conflict)),
    /**
     * As on a board. Inside a cell that is whole, the plain rules. Holding
     * whole cells, or being one -- a cell added or moved next to one that
     * was removed -- kept. Anything else is the remains of an edit to a
     * cell that is gone, and goes once the file is broken by it.
     */
    strayed: (stray, all) => {
      /**
       * A notebook that parses has no debris in it: cells moved and moved
       * again leave pieces of their text with both old neighbours deleted,
       * and those pieces are the cells -- one spanning two of them can even
       * look like a property.
       */
      if (clean) return false;
      /**
       * Touching a cell that parses, it is part of that cell -- a piece of
       * one typed again by a move, which can begin with the comma before
       * it or start like a property (`, "id": ...`) -- however much it
       * looks like the remains of something.
       */
      if (units.some((one) => overlaps(stray, one) && whole(one))) return false;
      if (units.some((one) => within(one, stray) && whole(one))) return false;
      if (parsesAsCell(stray.runs[0].text.trim().replace(/^,|,$/g, "")))
        return false;
      /**
       * Inside a broken cell's list of lines, where `sourceOf` reads it as
       * a line of its own -- typing whose quotes somebody else erased --
       * kept: the last resort writes the cell back with it.
       */
      if (units.some((one) => !whole(one) && inSource(text, one, stray)))
        return false;
      /**
       * Inside a line of a cell's source that reads whole, it is typing in
       * that line, whatever is broken around it -- debris after the cell
       * makes the cell's span broken, and that is no reason to drop what
       * was typed into one of its lines.
       */
      if (inLine(cells, stray)) return false;
      /**
       * Touching no cell that parses -- between cells, or inside a broken
       * one -- it is the remains of an edit to something removed. (Inside a
       * broken cell, dropping it can leave the cell more broken; the last
       * resort then writes that cell out whole again. Keeping such pieces
       * instead leaves debris that nothing ever clears, which is worse.)
       */
      return true;
    },
    extra: () => [
      ...danglingIn(text, cells, spans),
      ...laterCopies(text, units),
      ...notCells(cells),
    ],
  };
};

/**
 * Anything in the list of cells that is not a cell -- a line of a removed
 * cell's source, left one level up where it parses as a string -- goes,
 * with the comma before it (after it, if it is first). The list is written
 * by the notebook, never by hand, so nothing there but cells is anybody's.
 */
const notCells = (cells: Node | undefined): Edit[] => {
  if (cells === undefined || cells.kind !== "array") return [];
  const children = cells.children;
  const found: Edit[] = [];
  children.forEach((child, n) => {
    if (child.kind === "object" || child.kind === "missing") return;
    if (n > 0)
      found.push({
        offset: end(children[n - 1]),
        length: end(child) - end(children[n - 1]),
        content: "",
      });
    else if (children.length > 1)
      found.push({
        offset: child.offset,
        length: children[1].offset - child.offset,
        content: "",
      });
    // The only thing in the list: every cell around it removed while somebody typed in one.
    else found.push({ offset: child.offset, length: child.length, content: "" });
  });
  return found;
};

/**
 * The same cell twice, in different places -- two people moving it in
 * different directions at once, each typing it again where they put it.
 * Not one collision, so nothing settled it: the first copy in the file
 * stays, and every later one goes with the comma before it. The same on
 * every client, since it is read off the text.
 */
const laterCopies = (text: string, units: Span[]): Edit[] => {
  const seen = new Set<string>();
  const found: Edit[] = [];
  units.forEach((unit, n) => {
    const raw = text.slice(unit.offset, end(unit));
    const id = cellIdIn(raw);
    if (id === undefined) return;
    if (!seen.has(id)) {
      seen.add(id);
      return;
    }
    const before = units[n - 1];
    const from = before ? end(before) : unit.offset;
    if (/^[\s,]*$/.test(text.slice(from, unit.offset)))
      found.push({ offset: from, length: end(unit) - from, content: "" });
  });
  return found;
};

/**
 * Commas in the wrong number between cells: before the first, after the
 * last, or two between neighbours -- what removing and moving cells at
 * once leaves behind. The first comma between two cells stays; every other
 * comma in that gap goes.
 */
const danglingIn = (
  text: string,
  cells: Node | undefined,
  spans?: Span[],
): Edit[] => {
  if (cells === undefined || cells.kind !== "array") return [];
  const units =
    spans ??
    cells.children.map((cell) => ({
      offset: cell.offset,
      length: cell.length,
    }));
  const found: Edit[] = [];
  const gaps: { from: number; to: number; keep: boolean }[] = [];
  let from = cells.offset + 1;
  for (const unit of units) {
    gaps.push({ from, to: unit.offset, keep: gaps.length > 0 });
    from = end(unit);
  }
  gaps.push({ from, to: end(cells) - 1, keep: false });
  for (const gap of gaps) {
    // Only a gap that is nothing but commas and whitespace is between cells: anything else, and the cells are not where they seem.
    if (!/^[\s,]*$/.test(text.slice(gap.from, gap.to))) continue;
    let kept = !gap.keep;
    for (let at = gap.from; at < gap.to; at++) {
      if (text[at] !== ",") continue;
      if (!kept) kept = true;
      else found.push({ offset: at, length: 1, content: "" });
    }
  }
  return disjoint(found);
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure,
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  begun,
  everyPair,
  fewLost,
  holdsUp,
  keystroke,
  keystrokeInLayout,
  leftovers,
  madeMarkdown,
  readOnly,
  removedToTheLast,
  strandedCopy,
  together,
} from "./model.harness";

declare namespace NotebookText {
  /** an empty file is begun as a notebook with one cell; a file with anything in it is left alone */
  export type Begun = Expect<
    Invoke<typeof begun, []>,
    "=",
    { first: true; again: false; unchanged: true; reading: "notebook"; cells: 1 }
  >;

  /** a notebook keeps one cell: removing the last is refused, so two people adding into an empty list never glue theirs together */
  export type KeepsOneCell = Expect<
    Invoke<typeof removedToTheLast, []>,
    "=",
    { answered: [true, true, false]; left: ["load"] }
  >;

  /** a cell made markdown loses its outputs and run count, and a run finishing afterwards writes none back */
  export type MadeMarkdown = Expect<
    Invoke<typeof madeMarkdown, []>,
    "=",
    { changed: true; ran: false; keys: ["cell_type", "id", "metadata", "source"] }
  >;

  /** a read-only notebook writes nothing, whatever it is asked to do */
  export type ReadOnly = Expect<
    Invoke<typeof readOnly, []>,
    "=",
    { unchanged: true; cells: ["intro", "load", "plot"] }
  >;

  /** a keystroke in a cell is that keystroke in the file, and Enter splits a line in Jupyter's layout */
  export type Keystroke = Expect<
    Invoke<typeof keystroke, []>,
    "=",
    {
      typed: { removed: ""; inserted: "!" };
      enter: { removed: ""; inserted: '\\n",\n    "' };
      lines: ["import\n", " math\n", "x = 1\n", "print('loaded')"];
    }
  >;

  /** in a cell whose lines are laid out unevenly, a keystroke is still only that keystroke: the other lines, and what separates them, are left as they are -- so it rewrites nothing anybody else may be typing into, or carrying over from a move */
  export type KeystrokeInLayout = Table<
    typeof keystrokeInLayout,
    [
      [["load", "!", 18], { removed: ""; inserted: "!" }],
      [["load", "!", 12], { removed: ""; inserted: "!" }],
      [["load", "\n", 14], { removed: ""; inserted: '\\n",\n    "' }],
      [["plot", "!", 9], { removed: ""; inserted: "!" }],
      [["plot", "!", 2], { removed: ""; inserted: "!" }],
    ]
  >;

  /** a change to a cell's source splits again only the lines it is in: lines as Jupyter keeps them come out as `linesOf` would make them, and a line left without its newline stays a line of its own */
  export type LinesAfter = Table<
    typeof linesAfter,
    [
      [[["a\n", "b\n", "c"], "a\nbX\nc"], ["a\n", "bX\n", "c"]],
      [[["a\n", "b\n", "c"], "a\nb\nX\nc"], ["a\n", "b\n", "X\n", "c"]],
      [[["a\n", "b"], "a\nb\n"], ["a\n", "b\n"]],
      [[["a\n", "b\n"], ""], []],
      [[[], "x\ny"], ["x\n", "y"]],
      [[["与", "丌不"], "与丌不世"], ["与", "丌不世"]],
      [[["a", "b", "c"], "ac"], ["a", "c"]],
      [[["a", "b", "c"], "aXbc"], ["a", "Xb", "c"]],
      [[["a\n", "\n"], "aa\n"], ["aa\n"]],
      [[["a\n", "b\n", "c"], "ab\nc"], ["ab\n", "c"]],
    ]
  >;

  /** a copy of a cell left after the list's `]` (a four-browser storm's stored file): the last resort puts the file right, keeping the cell in the list */
  export type StrandedCopy = Expect<
    Invoke<typeof strandedCopy, []>,
    "=",
    {
      broken: true;
      repaired: true;
      reads: true;
      cells: ["intro: # Title\nSome words.", "load: import math\nx = 1\nprint('loaded')", "plot: y = x + 1"];
    }
  >;

  /** what storms leave that no deletion puts right -- a lone line in the list, the file's own keys gone, the list's brackets gone, a cell after the closing brace: each a notebook Jupyter opens once settled and repaired */
  export type Leftovers = Expect<
    Invoke<typeof leftovers, []>,
    "=",
    {
      lonely: { before: true; after: "ok"; ids: "" };
      wiped: { before: true; after: "ok"; ids: "intro load plot" };
      unlisted: { before: true; after: "ok"; ids: "plot" };
      after: { before: true; after: "ok"; ids: "intro load plot" };
    }
  >;

  /** two people at once, every client settling: one notebook, valid, with what the rule says */
  export type Together = Table<
    typeof together,
    [
      /** typing into one cell at one place: both kept */
      [
        args: [
          { type: "AB"; cell: "load"; at: 6 },
          { type: "xy"; cell: "load"; at: 6 },
        ],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            load: "importABxy math\nx = 1\nprint('loaded')";
            plot: "y = x + 1";
          };
          ids: ["intro", "load", "plot"];
        },
      ],
      /** Enter and typing at one place: both kept, the line split */
      [
        args: [
          { type: "\n"; cell: "load"; at: 3 },
          { type: "Q"; cell: "load"; at: 3 },
        ],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            load: "imp\nQort math\nx = 1\nprint('loaded')";
            plot: "y = x + 1";
          };
          ids: ["intro", "load", "plot"];
        },
      ],
      /** the same cell moved by both: once */
      [
        args: [{ move: "plot"; by: -1 }, { move: "plot"; by: -1 }],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            plot: "y = x + 1";
            load: "import math\nx = 1\nprint('loaded')";
          };
          ids: ["intro", "plot", "load"];
        },
      ],
      /** typing into a cell while it is moved: carried into where it went, by the mover */
      [
        args: [{ move: "plot"; by: -1 }, { type: "zz"; cell: "plot"; at: 2 }],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            plot: "y zz= x + 1";
            load: "import math\nx = 1\nprint('loaded')";
          };
          ids: ["intro", "plot", "load"];
        },
      ],
      /** Enter, quotes and a backslash too: the source is carried whole, its lines joined */
      [
        args: [{ move: "load"; by: 1 }, { type: '\n"q"\\'; cell: "load"; at: 3 }],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            plot: "y = x + 1";
            load: "imp\n\"q\"\\ort math\nx = 1\nprint('loaded')";
          };
          ids: ["intro", "plot", "load"];
        },
      ],
      /** moved by two at once while a third types in it: once, with the typing */
      [
        args: [{ move: "plot"; by: -1 }, { move: "plot"; by: -1 }, { type: "zz"; cell: "plot"; at: 2 }],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            plot: "y zz= x + 1";
            load: "import math\nx = 1\nprint('loaded')";
          };
          ids: ["intro", "plot", "load"];
        },
      ],
      /** removing beats changing: typing into a removed cell goes with it */
      [
        args: [{ remove: "plot" }, { type: "zz"; cell: "plot"; at: 2 }],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            load: "import math\nx = 1\nprint('loaded')";
          };
          ids: ["intro", "load"];
        },
      ],
      /** and a cell made markdown keeps no outputs from a run at the same moment */
      [
        args: [
          { kind: "markdown"; cell: "load" },
          { run: "load"; printed: "again\n" },
        ],
        expected: {
          same: true;
          valid: true;
          sources: {
            intro: "# Title\nSome words.";
            load: "import math\nx = 1\nprint('loaded')";
            plot: "y = x + 1";
          };
          ids: ["intro", "load", "plot"];
        },
      ],
    ]
  >;

  /**
   * every pair of 21 things two people can do at once -- typing, Enter,
   * erasing, adding, removing and moving cells at either end, changing a
   * cell's kind, running it, typing into the file's text -- ends as one
   * notebook Jupyter would open
   */
  export type EveryPair = Expect<
    Invoke<typeof everyPair, []>,
    "=",
    { tried: 441; bad: [] }
  >;

  /** two and three people doing anything for 30 rounds: nobody diverges, and the file almost always stays valid */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 30_000 }, Table<
    typeof holdsUp,
    [
      [
        args: [seeds: 30, rounds: 30, hear: 0.95, most: 1, crowd: 2],
        expected: { diverged: 0; fewInvalid: true },
      ],
      [
        args: [seeds: 30, rounds: 30, hear: 0.5, most: 3, crowd: 3],
        expected: { diverged: 0; fewInvalid: true },
      ],
    ]
  >>;

  /**
   * LOSS: of everything typed by a group, almost nothing is gone that
   * nobody chose to remove -- every letter is erased by someone who saw it,
   * gone with a cell somebody removed, or still there
   * (`json/ledger.harness.ts`). Not quite nothing: a line is a string in a
   * list, and a few ways of breaking that list at once still lose a
   * character now and then -- measured over 450 sessions, about 1 in 350
   * for five people hearing each other half the time (60 of 21,147), and
   * about 1 in 1,300 for three hearing each other nearly always (5 of 6,364
   * over 300). These 30 sessions lose 5 and 0; the bounds are those, and one
   * more.
   *
   * Not counted here, as a cell's own fate: typing in a cell somebody MOVED
   * at that moment, which the mover carries over (`json/moves.ts`) -- all
   * but 59 of those 21,147 (it was 369 before it did), and 2 of the 6,364
   * (76).
   */
  export type Loss = Configure<{ timeout: 60_000 }, Table<
    typeof fewLost,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.9, crowd: 3, most: 1], expected: { lost: true }],
      [args: [seeds: 30, rounds: 40, hear: 0.5, crowd: 5, most: 6], expected: { lost: true }],
    ]
  >>;
}
