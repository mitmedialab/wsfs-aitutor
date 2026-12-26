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
 *
 * THE PARTS. This file holds `NotebookText`, which reads the text into
 * cells and writes every change as an edit of it; what it is made of is
 * beside it, and re-exported from here as it always was: `nbformat.ts`
 * (Jupyter's format: a cell, its source as lines, a new notebook),
 * `judge.ts` (the rules settling deletes by), `repairs.ts` (what is written
 * when deleting is not enough) and `damage.ts` (what broken text still
 * says).
 */
import type * as Y from "yjs";

import { jsonTextEdit, type Edit } from "../../json/compile";
import { Crossings } from "../../json/crossings";
import { rebase } from "../../json/rebase";
import { project, valueOf, type Json, type Node, type Projection, type Span } from "../../json/parse";
import { write } from "../../json/shared";
import { Moves } from "../../json/moves";
import {
  cellJson,
  emptyNotebook,
  fieldEdits,
  joinText,
  newId,
  runMarkIn,
  render,
  sourceIn,
  sourceText,
  unitOf,
  type Cell,
  type Look,
  type Output,
  type RunMark,
  type Reading,
} from "./nbformat";
import { restoreCells, settle, type RepairContext } from "./repairs";

export { emptyNotebook, linesAfter, linesOf, NOTEBOOK, type Cell, type Output, type RunMark, type Reading } from "./nbformat";
export { notebookJudge } from "./judge";
export { cellSpans, sourceOf } from "./damage";

const end = (span: Span) => span.offset + span.length;

/** How a {@link NotebookText} writes, and when it reads. */
export type Options = {
  /** Called after every write, so the file gets stored. */
  onWrite?: () => void;
  /** Write nothing, settle nothing: every change is ignored (`ReadOnly`). */
  readonly?: boolean;
  /** When to read what somebody else changed. Default: a microtask. */
  schedule?: (callback: () => void) => void;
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
  readonly #settlementOrigin = { settlement: this.origin.notebook };
  readonly #crossings: Crossings;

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
      this.options.onWrite?.();
    this.#read();
    /**
     * Settled again after anybody's change but this notebook's own writes
     * -- its settlements included, since one can take more than one round
     * (a comma typed back in, then its duplicate taken out). Bounded, in
     * case two rounds ever undo each other.
     */
    if (transaction.origin === this.#settlementOrigin) {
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
  /** The notebook's own metadata as it last read cleanly: what `complete` (`repairs.ts`) writes back if it goes. */
  #lastMetadata: Json = { kernelspec: { display_name: "Python 3", language: "python", name: "python3" }, language_info: { name: "python" } };

  /** The last resort's wait: cleared by any change, so it fires only once the text has been left alone. */
  #quiet: ReturnType<typeof setTimeout> | undefined;
  #waitForQuiet() {
    clearTimeout(this.#quiet);
    if (this.options.readonly || this.#destroyed) return;
    const textBefore = this.text.toString();
    /**
     * Quiet, and then a moment more that is this client's own: every client
     * holding the notebook goes quiet at once, and several rewriting the
     * same broken stretch at the same moment, each from its own view,
     * delete between them far more than any one meant to (five browsers left
     * `{"cells": }: 5}`). The first to go is heard by the rest before their
     * own moment comes, and their text is no longer what they saw.
     */
    this.#quiet = setTimeout(() => {
      if (!this.#destroyed && this.text.toString() === textBefore) this.repair();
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
    if (this.options.readonly || this.#destroyed || !this.#crossings.any) return false;
    this.#look = undefined;
    const look = this.#getLook();
    if (look.status === "empty") return false;
    /*
     * A file that parses is not this method's -- unless its cells are no
     * longer a list: both brackets taken at once (`"cells": {...}`), which
     * reads, as no notebook.
     */
    if (look.projection.problems.length === 0 && look.cellsNode !== undefined) return false;
    const last = this.#lastClean.map((cell) => this.#lastCleanValues.get(cell.id)).filter((value) => value !== undefined);
    if (last.length === 0) return false;
    return restoreCells(look, last, this.#createRepairContext());
  }

  constructor(text: Y.Text, options: Options = {}) {
    this.text = text;
    this.options = options;
    this.#crossings = new Crossings(text, [this.#settlementOrigin]);
    text.observe(this.#observe);
    this.#moves = options.readonly
      ? undefined
      : new Moves<string, { node: Node }>(text, { find: this.#find, carry: this.#carry }, { settlerOrigin: () => this.#settlementOrigin, onWrite: options.onWrite });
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
   * Give `previousSource`, what the cell's box showed before the keystroke, and the
   * keystroke is made on what the file says now (`rebase`), deleting none of
   * what others typed that the box had not shown yet.
   */
  setSource(id: string, newSource: string, previousSource?: string): boolean {
    const look = this.#getLook();
    const node = this.#cellNode(look, id);
    if (node === undefined || this.#isHeld(node)) return false;
    const sourceNode = node.children.find(
      (child) => child.key?.name === "source",
    );
    if (sourceNode === undefined) return false;
    const current = valueOf(sourceNode);
    const now = Array.isArray(current) ? current.join("") : current;
    const source =
      previousSource === undefined || typeof now !== "string"
        ? newSource
        : rebase(previousSource, newSource, now);
    const raw = look.text.slice(sourceNode.offset, end(sourceNode));
    const next = this.#sourceText(look.text, sourceNode, source);
    if (next === raw) return true;
    this.#write([jsonTextEdit(sourceNode.offset, raw, next)]);
    return true;
  }

  /** `source` as the text of `sourceNode` (in `text`), in the layout its lines already have (`sourceText`). */
  #sourceText(text: string, sourceNode: Node, source: string): string {
    return sourceText(text, sourceNode, source, (node, extra) => this.#indent(node, extra));
  }

  /** Add a cell after `after` (or first, if undefined). Its id; `undefined` while the list of cells is broken. */
  addCell(
    after: string | undefined,
    kind: Cell["kind"] = "code",
    source = "",
  ): string | undefined {
    const look = this.#getLook();
    const list = look.cellsNode;
    if (list === undefined || list.kind !== "array" || list.broken)
      return undefined;
    const id = newId();
    const unit = unitOf(look.text);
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
   * as a board removes a record: two people removing neighbors at once
   * then take separate commas.
   */
  removeCell(id: string): boolean {
    const look = this.#getLook();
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
   * its comma, and typed again the other side of its neighbor -- the cell
   * that moved is the one picked up, so what somebody types into its
   * neighbor meanwhile is kept where it was. What they type into the cell
   * itself goes into the copy taken out, and this client carries it into
   * the copy it wrote (`json/moves.ts`).
   */
  moveCell(id: string, by: -1 | 1): boolean {
    const look = this.#getLook();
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
    const movingCell = cells[index];
    const own = look.text.slice(movingCell.offset, end(movingCell));
    const between = look.text.slice(end(cells[0]), cells[1].offset);
    const removal: Edit =
      index > 0
        ? {
            offset: end(cells[index - 1]),
            length: end(movingCell) - end(cells[index - 1]),
            content: "",
          }
        : {
            offset: movingCell.offset,
            length: cells[1].offset - movingCell.offset,
            content: "",
          };
    const neighbor = cells[other];
    const edit: Edit =
      by < 0
        ? { offset: neighbor.offset, length: 0, content: `${own}${between}` }
        : { offset: end(neighbor), length: 0, content: `${between}${own}` };
    const old = this.#moves?.remember(id, movingCell);
    this.#write([removal, edit]);
    if (old) this.#moves?.watch(old);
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
  #carry = (before: Projection, after: Projection, projection: Projection, match: { node: Node }): Edit[] => {
    const oldSource = before.root && sourceIn(before.root);
    const newSource = after.root && sourceIn(after.root);
    const target = match.node.children.find((child) => child.key?.name === "source");
    const now = sourceIn(match.node);
    if (oldSource === undefined || newSource === undefined || oldSource === newSource || target === undefined || now === undefined || this.#isHeld(match.node)) return [];
    const raw = projection.text.slice(target.offset, end(target));
    const next = this.#sourceText(projection.text, target, rebase(oldSource, newSource, now));
    return next === raw ? [] : [jsonTextEdit(target.offset, raw, next)];
  };

  /** Change what kind of cell it is. Outputs and the run count go when it stops being code (`CellMadeMarkdown`). */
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
  setOutputs(id: string, outputs: Output[], count: number | null, run?: RunMark): boolean {
    // Only a code cell has outputs: one made markdown since it was run keeps none (`CellMadeMarkdown`).
    if (this.cells.find((one) => one.id === id)?.kind !== "code") return false;
    return this.#rewriteCell(id, (value) => {
      if (value.cell_type !== "code") return value;
      if (run === undefined) return { ...value, execution_count: count, outputs };
      const metadata = (value.metadata ?? {}) as Record<string, unknown>;
      const ours = (metadata.wsfs ?? {}) as Record<string, unknown>;
      return {
        ...value,
        execution_count: count,
        metadata: { ...metadata, wsfs: { ...ours, ran: run } },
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
    this.#crossings.destroy();
    this.#moves?.destroy();
    this.#listeners.clear();
  }

  // ── inside ─────────────────────────────────────────────────────────────────

  #write(edits: Edit[]) {
    if (this.options.readonly || edits.length === 0) return;
    write(this.text, edits, this.origin);
    this.options.onWrite?.();
  }

  /**
   * One cell's value changed by `change`, written FIELD BY FIELD in the
   * file's own layout (`fieldEdits`, which says why).
   */
  #rewriteCell(
    id: string,
    change: (value: Record<string, unknown>) => Record<string, unknown>,
  ): boolean {
    if (this.options.readonly) return false;
    const look = this.#getLook();
    const node = this.#cellNode(look, id);
    if (node === undefined || this.#isHeld(node)) return false;
    const value = valueOf(node) as Record<string, unknown>;
    const edits = fieldEdits(look.text, node, value, change(value));
    if (edits.length === 0) return true;
    this.text.doc!.transact(() => {
      for (const edit of edits) {
        if (edit.replace) {
          this.text.insert(edit.offset, edit.content);
          this.text.delete(edit.offset + edit.content.length, edit.length);
        } else {
          if (edit.length > 0) this.text.delete(edit.offset, edit.length);
          if (edit.content) this.text.insert(edit.offset, edit.content);
        }
      }
    }, this.origin);
    this.options.onWrite?.();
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

  #getLook(): Look {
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

  #depth(node: Node): number {
    return node.path.length;
  }

  #indent(node: Node, extra: number) {
    return unitOf(this.#getLook().text).repeat(this.#depth(node) + extra);
  }

  #read() {
    const look = this.#getLook();
    if (look === this.#readLook) return;
    this.#readLook = look;
    const cells: Cell[] = [];
    const seenIds = new Set<string>();
    for (const node of look.cellsNode?.children ?? []) {
      const id = this.#idOf(node);
      if (id === undefined || seenIds.has(id)) continue;
      seenIds.add(id);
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
        source: joinText(value.source),
        outputs: Array.isArray(value.outputs)
          ? (value.outputs as Output[])
          : [],
        count:
          typeof value.execution_count === "number"
            ? value.execution_count
            : null,
        ...runMarkIn(value.metadata),
        held: false,
      };
      this.#lastGood.set(id, cell);
      this.#lastValue.set(id, value);
      cells.push(cell);
    }
    const problems = look.projection.problems
      .slice(0, 5)
      .map(({ offset, line, message }) => ({ offset, line, message }));
    const hasChanged =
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
    if (hasChanged) for (const listener of this.#listeners) listener();
  }

  /** Settle what people did at once, the same way every client does (`repairs.ts`'s `settle`). */
  #settle() {
    settle(this.#getLook(), this.#createRepairContext());
  }

  /** What the repairs read of this notebook, and write through, for one round (`RepairContext`). */
  #createRepairContext(): RepairContext {
    return {
      text: this.text,
      crossings: this.#crossings,
      origin: this.#settlementOrigin,
      reportWrite: () => this.options.onWrite?.(),
      lastValue: this.#lastValue,
      cells: this.#cells,
      metadata: this.#lastMetadata,
    };
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure,
  Expect,
  Invoke,
  Table,
} from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  beginTwice,
  everyPair,
  fewLost,
  halfWritten,
  holdsUp,
  keystroke,
  keystrokeInLayout,
  leftovers,
  makeMarkdown,
  readOnly,
  removeToTheLast,
  strandedCopy,
  together,
} from "./model.harness";

declare namespace NotebookText {
  /** an empty file is begun as a notebook with one cell; a file with anything in it is left alone */
  export type NewNotebook = Expect<
    Invoke<typeof beginTwice, []>,
    "=",
    { first: true; again: false; unchanged: true; reading: "notebook"; cells: 1 }
  >;

  /** a notebook keeps one cell: removing the last is refused, so two people adding into an empty list never glue theirs together */
  export type KeepsOneCell = Expect<
    Invoke<typeof removeToTheLast, []>,
    "=",
    { answers: [true, true, false]; cellsLeft: ["load"] }
  >;

  /** a cell made markdown loses its outputs and run count, and a run finishing afterwards writes none back */
  export type CellMadeMarkdown = Expect<
    Invoke<typeof makeMarkdown, []>,
    "=",
    { hasChangedKind: true; hasWrittenOutputs: false; keys: ["cell_type", "id", "metadata", "source"] }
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
      character: { removedText: ""; insertedText: "!" };
      enter: { removedText: ""; insertedText: '\\n",\n    "' };
      lines: ["import\n", " math\n", "x = 1\n", "print('loaded')"];
    }
  >;

  /** in a cell whose lines are laid out unevenly, a keystroke is still only that keystroke: the other lines, and what separates them, are left as they are -- so it rewrites nothing anybody else may be typing into, or carrying over from a move */
  export type KeystrokeInLayout = Table<
    typeof keystrokeInLayout,
    [
      [["load", "!", 18], { removedText: ""; insertedText: "!" }],
      [["load", "!", 12], { removedText: ""; insertedText: "!" }],
      [["load", "\n", 14], { removedText: ""; insertedText: '\\n",\n    "' }],
      [["plot", "!", 9], { removedText: ""; insertedText: "!" }],
      [["plot", "!", 2], { removedText: ""; insertedText: "!" }],
    ]
  >;

  /** what one person has half-written in the text stays as it is: nothing in it is anybody else's to mend */
  export type HalfWritten = Expect<Invoke<typeof halfWritten, []>, "=", true>;

  /** a copy of a cell left after the list's `]` (a four-browser storm's stored file): the last resort puts the file right, keeping the cell in the list */
  export type StrandedCopy = Expect<
    Invoke<typeof strandedCopy, []>,
    "=",
    {
      broken: true;
      repaired: true;
      readable: true;
      cells: ["intro: # Title\nSome words.", "load: import math\nx = 1\nprint('loaded')", "plot: y = x + 1"];
    }
  >;

  /**
   * what storms leave that no deletion puts right -- a lone line in the list,
   * the file's own keys gone, the list's brackets gone, a cell after the
   * closing brace: each a notebook Jupyter opens once settled and repaired.
   * A repair that writes the end of the file -- its own keys put back, or a
   * cell taken back from past the brace -- ends it as Jupyter does, with a
   * newline; one that does not leaves the ending it had (this test's file,
   * from `JSON.stringify`, has none).
   */
  export type Leftovers = Expect<
    Invoke<typeof leftovers, []>,
    "=",
    {
      lonely: { before: true; after: "ok"; ids: ""; ending: "}" };
      wiped: { before: true; after: "ok"; ids: "intro load plot"; ending: "}\n" };
      unlisted: { before: true; after: "ok"; ids: "plot"; ending: "}" };
      after: { before: true; after: "ok"; ids: "intro load plot"; ending: "}\n" };
    }
  >;

  /** two people at once, every client settling: one notebook, valid, with what the rule says */
  export type Together = Table<
    typeof together,
    [
      /** a cell removed while somebody types a quote in it: the cell after it stays */
      [
        args: [{ remove: "intro" }, { type: '"q"'; cell: "intro"; at: 2 }],
        expected: {
          same: true;
          valid: true;
          sources: { load: "import math\nx = 1\nprint('loaded')"; plot: "y = x + 1" };
          ids: ["load", "plot"];
        },
      ],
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
          { run: "load"; output: "again\n" },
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
        expected: { divergences: 0; fewInvalid: true },
      ],
      [
        args: [seeds: 30, rounds: 30, hear: 0.5, most: 3, crowd: 3],
        expected: { divergences: 0; fewInvalid: true },
      ],
    ]
  >>;

  /**
   * LOSS: of everything typed by a group, almost nothing is gone that
   * nobody chose to remove -- every letter is erased by someone who saw it,
   * gone with a cell somebody removed, or still there
   * (`json/ledger.harness.ts`). A whole cell gone that
   * nobody removed counts as every letter in it. Not quite nothing: a cell
   * in pieces -- moved, or typed over, by several people at once -- can still
   * be cleared away with the pieces. Measured over 240 other sessions, 90 of
   * 11,294 letters for five people hearing each other half the time and 25 of
   * 5,169 for three hearing each other nearly always, most of them in such
   * cells. These 30 sessions lose 6 and 1; the bounds are those.
   *
   * Not counted here, as a cell's own fate: typing in a cell somebody MOVED
   * at that moment, which the mover carries over (`json/moves.ts`) -- all
   * but 59 of those 21,147 (it was 369 before it did), and 2 of the 6,364
   * (76).
   */
  export type Loss = Configure<{ timeout: 60_000 }, Table<
    typeof fewLost,
    [
      [args: [seeds: 30, rounds: 30, hear: 0.9, crowd: 3, most: 1], expected: { lossWithinBound: true }],
      [args: [seeds: 30, rounds: 40, hear: 0.5, crowd: 5, most: 6], expected: { lossWithinBound: true }],
    ]
  >>;
}
