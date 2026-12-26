/**
 * Jupyter's notebook format (nbformat 4.5), as `NotebookText` (`model.ts`)
 * reads and writes it: a cell as the notebook shows it (`Cell`), what in a
 * notebook is text (`NOTEBOOK`), a cell's source as Jupyter keeps it --
 * lines -- and written back in the layout its lines already have
 * (`linesOf`, `linesAfter`, `sourceText`), a new notebook and a new cell as
 * Jupyter writes them, a value in the file's own indent (`render`), and a
 * cell's fields changed one by one in that layout (`fieldEdits`).
 *
 * And the text as read once per change (`Look`), which the judge
 * (`judge.ts`) and the repairs (`repairs.ts`) are handed too.
 */
import { commonEnds } from "../../common-ends";
import type { Edit } from "../../json/compile";
import { formatOf, valueOf, type Node, type Projection, type Span } from "../../json/parse";
import type { Policy } from "../../json/settle";
import type { Entry } from "../whiteboard/board-file";
import { entryEdits } from "../whiteboard/edits";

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
  runMark?: RunMark;
  /** Its text is broken: shown as it last was, and not written to. */
  held: boolean;
};

/** One of a cell's outputs, as nbformat has it: `stream`, `display_data`, `execute_result` or `error`. */
export type Output = { output_type: string; [key: string]: unknown };

/** A run's mark: the kernel it ran in, and when. */
export type RunMark = { kernel: string; at: string };

/** Whether the file reads as a notebook, and what is wrong with its text. */
export type Reading = {
  /** `empty`: nothing written yet. `not-a-notebook`: text with no list of cells. */
  status: "empty" | "notebook" | "not-a-notebook";
  /** Where the text does not parse, by offset and line, in the parser's words. */
  problems: { offset: number; line: number; message: string }[];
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
export const sourceIn = (cell: Node): string | undefined => {
  const node = cell.children.find((child) => child.key?.name === "source");
  const value = node && valueOf(node);
  if (typeof value === "string") return value;
  return Array.isArray(value) && value.every((line) => typeof line === "string") ? value.join("") : undefined;
};

/**
 * A source as Jupyter keeps it: lines, each but the last ending in its
 * newline. But for none at all, which is one empty line, `""`: its quotes
 * hold what two people type there at once.
 */
export const linesOf = (source: string): string[] => {
  if (source === "") return [""];
  const lines = source
    .split("\n")
    .map((line, n, all) => (n < all.length - 1 ? `${line}\n` : line));
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/**
 * `source` as lines, where it was `lines` before a change: the lines the
 * change is in split again (`linesOf`), the others kept as they are. For
 * lines as Jupyter keeps them, the same as `linesOf(source)`, but for a last
 * line taken out; for lines a text editor or a merge left otherwise -- one not ending in its newline,
 * in the middle -- the change still touches only its own lines, rather
 * than joining the others and writing them again.
 *
 * A last line all of which is taken out stays as an empty one, `""`, where
 * Jupyter keeps none: its quotes are what holds the words somebody else is
 * typing in it. Without them those land bare in the list, or, in a cell that
 * was added and whose neighbors have gone, look like what is left of a
 * removed one.
 */
export const linesAfter = (lines: string[], source: string): string[] => {
  const oldSource = lines.join("");
  // Where the change is: what is the same at each end.
  const { start: head, end: tail } = commonEnds(oldSource, source);
  // The lines it is in: from the one it starts in to the one it ends in.
  let first = 0;
  let start = 0;
  while (first < lines.length - 1 && start + lines[first].length <= head) start += lines[first++].length;
  let last = first;
  let stop = start + (lines[first]?.length ?? 0);
  while (last < lines.length - 1 && stop < oldSource.length - tail) stop += lines[++last].length;
  const sliceChangedSource = () => source.slice(start, source.length - (oldSource.length - stop));
  // A newline taken out joins the next line to these.
  while (last < lines.length - 1 && lines[last].endsWith("\n") && !sliceChangedSource().endsWith("\n")) stop += lines[++last].length;
  const words = sliceChangedSource();
  const changed = words === "" && last < lines.length - 1 ? [] : linesOf(words);
  return [...lines.slice(0, first), ...changed, ...lines.slice(last + 1)];
};

/**
 * `source` as the text of `sourceNode` (in `text`), in the layout its lines
 * already have. Only what changed is written: the lines the change is in
 * (`linesAfter`), as Jupyter would write them; the lines before and after
 * those, and what separates them, exactly as they are -- even where the
 * file lays its lines out unevenly (a blank line between two, an escape
 * Jupyter would not write, a line not ending in its newline). Written
 * wider, the change would delete and write again characters somebody else
 * may be typing between, or carrying over from a move. `indent` is the
 * file's indent for a line `extra` levels inside a node, for a list that
 * has no lines to copy it from.
 */
export const sourceText = (text: string, sourceNode: Node, source: string, indent: (node: Node, extra: number) => string): string => {
  if (sourceNode.kind === "string") return JSON.stringify(source);
  const children = sourceNode.children;
  const oldLines = children.map((child) => valueOf(child));
  const lines = oldLines.every((line) => typeof line === "string") ? linesAfter(oldLines as string[], source) : linesOf(source);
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
  const writeLine = (line: string, n: number) =>
    n < head ? raw(children[n]) : n >= lines.length - tail ? raw(children[n + shift]) : JSON.stringify(line);
  /** What separates line `n` from the next: as it was after an unchanged line or before one, else like the first. */
  const separator = (n: number) =>
    (n < head ? gaps[n] : n + 1 >= lines.length - tail ? gaps[n + shift] : undefined) ??
    gaps[0] ??
    `,\n${indent(sourceNode, 1)}`;
  const open =
    children.length >= 1
      ? text.slice(sourceNode.offset, children[0].offset)
      : `[\n${indent(sourceNode, 1)}`;
  const close =
    children.length >= 1
      ? text.slice(end(children.at(-1)!), end(sourceNode))
      : `\n${indent(sourceNode, 0)}]`;
  return open + lines.map((line, n) => writeLine(line, n) + (n < lines.length - 1 ? separator(n) : "")).join("") + close;
};

/** The cells of a notebook's projection. */
export const walkCells = (projection: Projection): Node[] =>
  projection.root?.children.find((child) => child.key?.name === "cells")?.children ?? [];

/** A cell id made from a cell's own text: the same on every client that reads the same text. */
export const idFrom = (text: string) => {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `c${hash.toString(36)}`;
};

/** A source as one string, whether the file keeps it as lines or as one string. */
export const joinText = (value: unknown): string =>
  Array.isArray(value)
    ? value.map((line) => (typeof line === "string" ? line : "")).join("")
    : typeof value === "string"
      ? value
      : "";

/** A cell's run mark, from its metadata, when it has a well-formed one. */
export const runMarkIn = (metadata: unknown): { runMark?: RunMark } => {
  const runInfo = (metadata as { wsfs?: { ran?: Partial<RunMark> } } | undefined)?.wsfs?.ran;
  return typeof runInfo?.kernel === "string"
    ? { runMark: { kernel: runInfo.kernel, at: typeof runInfo.at === "string" ? runInfo.at : "" } }
    : {};
};

/** A new, random cell id, as nbformat 4.5 has them. */
export const newId = () => Math.random().toString(36).slice(2, 10);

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
          source: [""],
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
export const cellJson = (kind: Cell["kind"], id: string, source: string) =>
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
export const render = (value: unknown, unit: string, depth: number) => {
  const text = JSON.stringify(value, null, unit === "" ? undefined : unit);
  return unit === "" ? text : text.split("\n").join(`\n${unit.repeat(depth)}`);
};

/** The file's indent unit: one space, as Jupyter writes it, unless the file says otherwise. */
export const unitOf = (text: string): string => {
  if (!text.includes("\n")) return "";
  const format = formatOf(text);
  return format.insertSpaces ? " ".repeat(format.tabSize) : "\t";
};

/**
 * A cell's value changed from `value` to `next`, as edits of its text
 * (`text`), FIELD BY FIELD in the file's own layout: a field removed takes
 * its comma, a field added goes where Jupyter sorts it, and a field changed
 * is its value written whole -- typed in BEFORE the old value is deleted
 * (`replace`), so that it is typed against the field's colon, which is
 * live, and not the old value, which is not. Then removing the field (a
 * cell made markdown) beats changing it (a run's outputs arriving), and two
 * people changing it at once collide in one place, settled like any other
 * two values. Last first, to be made in order.
 */
export const fieldEdits = (
  text: string,
  node: Node,
  value: Record<string, unknown>,
  next: Record<string, unknown>,
): (Edit & { replace: boolean })[] => {
  const unit = unitOf(text);
  const depth = node.path.length + 1;
  const fields = node.children.filter((child) => child.key !== undefined);
  const entries: Entry[] = fields.map((child) => ({
    key: child.key!.name,
    keySpan: child.key!,
    value: { offset: child.offset, length: child.length },
    property: child.property ?? child,
    intact: child.intact,
  }));
  const keysToRemove = new Set(
    Object.keys(value).filter((key) => !(key in next)),
  );
  const fieldsToAdd = Object.keys(next)
    .filter((key) => !(key in value))
    .map((key) => ({ key, json: render(next[key], unit, depth) }));
  const replacements: Edit[] = [];
  for (const child of fields) {
    const key = child.key!.name;
    if (
      !(key in next) ||
      JSON.stringify(valueOf(child)) === JSON.stringify(next[key])
    )
      continue;
    replacements.push({
      offset: child.offset,
      length: child.length,
      content: render(next[key], unit, depth),
    });
  }
  const structural =
    keysToRemove.size > 0 || fieldsToAdd.length > 0
      ? entryEdits(text, { span: node, entries }, keysToRemove, fieldsToAdd, {
          separator: `,\n${unit.repeat(depth)}`,
          colon: ": ",
          inside: `\n${unit.repeat(depth)}$\n${unit.repeat(depth - 1)}`,
        })
      : [];
  const all = [
    ...replacements.map((edit) => ({ ...edit, replace: true })),
    ...structural.map((edit) => ({ ...edit, replace: false })),
  ];
  return all.sort((x, y) => y.offset - x.offset);
};

/** The id of the cell `raw` is, read as JSON; undefined when it is not one (no id, no kind). */
export const cellIdIn = (raw: string): string | undefined => {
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

/** Whether `raw` reads as a whole cell: an id and a kind. */
export const parsesAsCell = (raw: string) => cellIdIn(raw) !== undefined;

/** The text as a notebook, read once per change to it. */
export type Look = {
  text: string;
  projection: Projection;
  cellsNode?: Node;
  status: Reading["status"];
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace linesAfter {
  /** a change to a cell's source splits again only the lines it is in: lines as Jupyter keeps them come out as `linesOf` would make them, and a line left without its newline stays a line of its own */
  export type LinesAfter = Table<
    typeof linesAfter,
    [
      [[["a\n", "b\n", "c"], "a\nbX\nc"], ["a\n", "bX\n", "c"]],
      [[["a\n", "b\n", "c"], "a\nb\nX\nc"], ["a\n", "b\n", "X\n", "c"]],
      [[["a\n", "b"], "a\nb\n"], ["a\n", "b\n"]],
      [[["a\n", "b\n"], ""], [""]],
      [[["a\n", "b"], "a\n"], ["a\n", ""]],
      [[[], "x\ny"], ["x\n", "y"]],
      [[["与", "丌不"], "与丌不世"], ["与", "丌不世"]],
      [[["a", "b", "c"], "ac"], ["a", "c"]],
      [[["a", "b", "c"], "aXbc"], ["a", "Xb", "c"]],
      [[["a\n", "\n"], "aa\n"], ["aa\n"]],
      [[["a\n", "b\n", "c"], "ab\nc"], ["ab\n", "c"]],
    ]
  >;
}
