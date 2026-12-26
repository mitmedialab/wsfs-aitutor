/**
 * The rules a notebook's text is settled by when people change it at once
 * (`notebookJudge`): the plain JSON rules with what a notebook calls text
 * (`NOTEBOOK`), and what a list of cells -- which nobody writes by hand --
 * can take that a hand-written list cannot: a cell there twice, a line of a
 * removed cell or its closing brackets left in the list, commas in the wrong
 * number. Deletions, read off the text, so the same on every client.
 *
 * `repairs.ts`'s `settle` runs it, then the repairs a deletion cannot make.
 */
import type { Edit } from "../../json/compile";
import { project, type Node, type Projection, type Span } from "../../json/parse";
import { blank, disjoint, documentJudge, overlaps, within, type Judge } from "../../json/settle";
import type { Conflict } from "../../json/shared";
import { spareWhole } from "../../json/whole-objects";
import { cellIdIn, NOTEBOOK, parsesAsCell } from "./nbformat";
import { sourceOf, wholeCellsIn } from "./damage";

const end = (span: Span) => span.offset + span.length;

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
  const list = sourceOf(text.slice(cell.offset, end(cell)));
  return list !== undefined && stray.offset > cell.offset + list.offset && end(stray) < cell.offset + end(list);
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
  /** The cells that read whole, wherever they are while the notebook does not read. */
  const wholes = clean ? units.filter(whole) : wholeCellsIn(text);
  /** Whether a run is somebody putting cells in: after its commas and spaces it opens one, or is one whole. */
  const adds = (run: Parameters<Judge["matters"]>[0]["runs"][number]) => {
    const first = run.pieces.find(({ offset, length }) => !/^[\s,]*$/.test(text.slice(offset, offset + length)));
    if (first === undefined) return false;
    const at = first.offset + /^[\s,]*/.exec(text.slice(first.offset, end(first)))![0].length;
    return wholes.some((cell) => cell.offset === at) || /^\{\s*"(?:cell_type|id)"\s*:/.test(text.slice(at, at + 200));
  };
  /**
   * Cells that would read whole but for somebody else's writing stranded in
   * them -- a cell moved, typed again in its new place, while a run wrote its
   * count and outputs against the old -- and that writing, which goes instead
   * of the cell. As much of it stays as the cell still reads with.
   */
  const rescue = (all: readonly Conflict[]) => {
    const spans: Span[] = [];
    const intruders = new Set<Conflict>();
    for (const stray of all) {
      const at = stray.offset + /^[\s,]*/.exec(stray.runs[0].text)![0].length;
      if (text[at] !== "{" || wholes.some((one) => one.offset === at)) continue;
      const cellWithout = (others: readonly Conflict[]) => wholeCellsIn(blank(text, others)).find((one) => one.offset === at);
      let gone = all.filter((one) => one.offset > at && one.runs[0].client !== stray.runs[0].client);
      const cell = cellWithout(gone);
      if (cell === undefined) continue;
      gone = gone.filter((one) => overlaps(one, cell));
      for (const one of [...gone]) {
        const fewer = gone.filter((other) => other !== one);
        if (cellWithout(fewer)) gone = fewer;
      }
      spans.push(cellWithout(gone) ?? cell);
      for (const one of gone) intruders.add(one);
    }
    return { spans, intruders };
  };
  let rescued: (ReturnType<typeof rescue> & { of: readonly Conflict[] }) | undefined;
  /** Two people putting a cell each in one place: both stay, side by side. */
  const bothAdd = (conflict: Parameters<Judge["matters"]>[0]) =>
    conflict.runs.some(adds) && conflict.runs.every((run) => adds(run) || /^[\s,]*$/.test(run.text));
  return {
    ...plain,
    spared: (clearing) => spareWhole(text, [...wholes, ...(rescued?.spans ?? [])], clearing),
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
      !bothAdd(conflict) &&
      (twice.some((cell) => overlaps(cell, conflict)) ||
        (!units.some((one) => inSource(text, one, conflict)) && plain.matters(conflict))),
    /**
     * As on a board. Inside a cell that is whole, the plain rules. Holding
     * whole cells, or being one -- a cell added or moved next to one that
     * was removed -- kept. Anything else is the remains of an edit to a
     * cell that is gone, and goes once the file is broken by it.
     */
    shouldDrop: (stray, all) => {
      /**
       * A notebook that parses has no debris in it: cells moved and moved
       * again leave pieces of their text with both old neighbors deleted,
       * and those pieces are the cells -- one spanning two of them can even
       * look like a property.
       */
      if (clean) return false;
      if (rescued?.of !== all) rescued = { ...rescue(all), of: all };
      if (rescued.intruders.has(stray)) return true;
      if (rescued.spans.some((one) => overlaps(stray, one))) return false;
      /**
       * Touching a cell that parses, it is part of that cell -- a piece of
       * one typed again by a move, which can begin with the comma before
       * it or start like a property (`, "id": ...`) -- however much it
       * looks like the remains of something.
       */
      if (wholes.some((one) => overlaps(stray, one))) return false;
      if (parsesAsCell(stray.runs[0].text.trim().replace(/^,|,$/g, "")))
        return false;
      /**
       * Inside a broken cell's list of lines, where `sourceOf` reads it as
       * a line of its own -- typing whose quotes somebody else erased --
       * kept.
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
       * broken cell, dropping it can leave the cell more broken, for a person
       * to mend. Keeping such pieces instead leaves debris that nothing ever
       * clears, which is worse.)
       */
      return true;
    },
    betweenItems: () => [...danglingIn(text, cells, spans), ...laterCopies(text, clean ? units : wholes)],
    extra: () => (clean ? notCells(cells) : strayClosers(text, wholes)),
  };
};

/**
 * Asked only of a notebook that reads: while it does not, a stray quote makes
 * the parse take the cells after it for strings.
 *
 * Anything in the list of cells that is not a cell -- a line of a removed
 * cell's source, left one level up where it parses as a string -- goes,
 * with the comma before it (after it, if it is first). The list is written
 * by the notebook, never by hand, so nothing there but cells is anybody's.
 */
const notCells = (cells: Node | undefined): Edit[] => {
  if (cells === undefined || cells.kind !== "array") return [];
  const children = cells.children;
  const edits: Edit[] = [];
  children.forEach((child, n) => {
    if (child.kind === "object" || child.kind === "missing") return;
    if (n > 0)
      edits.push({
        offset: end(children[n - 1]),
        length: end(child) - end(children[n - 1]),
        content: "",
      });
    else if (children.length > 1)
      edits.push({
        offset: child.offset,
        length: children[1].offset - child.offset,
        content: "",
      });
    // The only thing in the list: every cell around it removed while somebody typed in one.
    else edits.push({ offset: child.offset, length: child.length, content: "" });
  });
  return edits;
};

/**
 * The end of a removed cell, left between two whole ones: `]` and `}` that
 * close nothing (`{a},\n ]\n },\n {b}`), with commas and spaces. They go, but
 * for one comma. Only if the text then reads better than it did, since the
 * bracket that ends the list can stand before an item as well. Deletions, the
 * same on every client, and of nothing anybody would type there.
 */
const strayClosers = (text: string, whole: readonly Span[]): Edit[] => {
  const problemsIn = (one: string) => project(one, "json").problems.length;
  const edits: Edit[] = [];
  whole.slice(1).forEach((after, n) => {
    const from = whole[n].offset + whole[n].length;
    const gap = text.slice(from, after.offset);
    if (!/^[\s,\]}]*[\]}][\s,\]}]*$/.test(gap)) return;
    const comma = gap.indexOf(",");
    if (problemsIn(`${text.slice(0, from)},${text.slice(after.offset)}`) >= problemsIn(text)) return;
    if (comma < 0) edits.push({ offset: from, length: gap.length, content: "" });
    else
      edits.push(
        { offset: from, length: comma, content: "" },
        { offset: from + comma + 1, length: gap.length - comma - 1, content: "" },
      );
  });
  return edits.filter((one) => one.length > 0);
};

/**
 * The same cell twice, in different places -- two people moving it in
 * different directions at once, each typing it again where they put it.
 * Not one collision, so nothing settled it: the first copy in the file
 * stays, and every later one goes with the comma before it. The same on
 * every client, since it is read off the text.
 */
const laterCopies = (text: string, units: Span[]): Edit[] => {
  const seenIds = new Set<string>();
  const edits: Edit[] = [];
  units.forEach((unit, n) => {
    const raw = text.slice(unit.offset, end(unit));
    const id = cellIdIn(raw);
    if (id === undefined) return;
    if (!seenIds.has(id)) {
      seenIds.add(id);
      return;
    }
    const before = units[n - 1];
    const from = before ? end(before) : unit.offset;
    if (/^[\s,]*$/.test(text.slice(from, unit.offset)))
      edits.push({ offset: from, length: end(unit) - from, content: "" });
  });
  return edits;
};

/**
 * Commas in the wrong number between cells: before the first, after the
 * last, or two between neighbors -- what removing and moving cells at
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
  const edits: Edit[] = [];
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
    let hasKeptOne = !gap.keep;
    for (let at = gap.from; at < gap.to; at++) {
      if (text[at] !== ",") continue;
      if (!hasKeptOne) hasKeptOne = true;
      else edits.push({ offset: at, length: 1, content: "" });
    }
  }
  return disjoint(edits);
};
