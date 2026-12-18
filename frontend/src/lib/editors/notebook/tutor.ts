/**
 * A notebook, for the tutor: its text, in words, and edits by path carried
 * out through the notebook's own operations -- so a cell's source the tutor
 * changes is typed as the characters that changed, and merges with the
 * person typing in that cell, exactly as a second person's typing would.
 *
 * The paths are the file's own: `cells[2].source`, `cells[0].cell_type`, an
 * insert into `cells`. Anything else (a cell's metadata, say) is changed in
 * the text directly, by the same compiled edits the structure editor makes.
 */
import type * as Y from "yjs";

import { JsonDocument, parsePath, pathText, type DocEdit, type Format } from "../../json/document";
import type { Json } from "../../json/parse";
import type { DocumentHandle, EditResult } from "../../documents/registry.svelte";
import { NOTEBOOK, type Cell, type NotebookText, type Output } from "./model";
import { holdingOf } from "./outputs";

const joinText = (value: unknown) => (Array.isArray(value) ? value.join("") : typeof value === "string" ? value : "");

const describeOutput = (output: Output) => {
  if (output.output_type === "stream") return joinText(output.text).trimEnd().slice(0, 400);
  if (output.output_type === "error") return `${output.ename}: ${output.evalue}`;
  const data = (output.data ?? {}) as Record<string, unknown>;
  const holding = holdingOf(output);
  if (holding && Object.keys(holding.held).some((mime) => mime.startsWith("image/"))) return "[a figure]";
  if (typeof data["image/png"] === "string") return "[a figure]";
  return joinText(data["text/plain"]).slice(0, 400);
};

/** A notebook in words: each cell's index, kind, source and what its last run printed. */
export const describeNotebook = (cells: Cell[]) => {
  const lines = [`Notebook: ${cells.length} cell${cells.length === 1 ? "" : "s"}.`];
  cells.forEach((cell, index) => {
    lines.push(`\n[${index}] ${cell.kind}${cell.kind === "code" ? ` [${cell.count ?? " "}]` : ""} (id ${cell.id})`);
    lines.push(...(cell.source === "" ? ["  (empty)"] : cell.source.split("\n").map((line) => `  ${line}`)));
    const outs = cell.outputs.map(describeOutput).filter(Boolean);
    if (outs.length) lines.push(`  -> ${outs.join("\n     ").slice(0, 1_200)}`);
  });
  return lines.join("\n");
};

const ANY: Format<Json | undefined> = { policy: NOTEBOOK, empty: () => ({}), read: (value) => value };

/**
 * A notebook's handle for the tutor (`documents/registry.svelte.ts`): its
 * text, in words, a picture, and edits by path. Each edit is carried out
 * through the notebook's own operations where it has one; `lastRead`, when
 * given, is the text the edits were worked out from, so a cell is found
 * again by id. Call `destroy` when the notebook closes.
 */
export const notebookHandle = (
  notebook: NotebookText,
  where: { entry: string; path: string; text: Y.Text; picture: () => Promise<Blob | undefined> },
): Omit<DocumentHandle, "edit"> & { edit: (edits: DocEdit[], lastRead?: string) => EditResult; destroy: () => void } => {
  // For edits the notebook has no operation of its own for; it settles the text itself.
  const plain = new JsonDocument(where.text, ANY, { settle: false });
  /**
   * The cells as the tutor last READ them, when it says what it read. Its
   * indices are into that, not into the notebook now: somebody may have
   * added a cell in front since, and "cell 2" is the cell it was looking at
   * -- found again by id -- not whatever is second now.
   */
  type CellsAsRead = { id: string; source: string }[];
  const readOf = (lastRead: string | undefined): CellsAsRead | undefined => {
    if (lastRead === undefined) return undefined;
    try {
      const cells = (JSON.parse(lastRead) as { cells?: { id?: unknown; source?: unknown }[] }).cells;
      if (!Array.isArray(cells)) return undefined;
      return cells.map((cell) => ({ id: typeof cell.id === "string" ? cell.id : "", source: joinText(cell.source) }));
    } catch {
      return undefined;
    }
  };
  let cellsAsRead: CellsAsRead | undefined;
  const idAt = (index: unknown) => {
    if (typeof index !== "number") return undefined;
    if (cellsAsRead === undefined) return notebook.cells[index]?.id;
    const id = cellsAsRead[index]?.id;
    return id && notebook.cells.some((cell) => cell.id === id) ? id : undefined;
  };

  const one = (edit: DocEdit): { ok: boolean; why?: string } => {
    const path = parsePath(edit.path ?? []);
    const cells = notebook.cells;
    if (path[0] === "cells") {
      if (edit.op === "set" && path.length === 3 && path[2] === "source") {
        const id = idAt(path[1]);
        if (!id) return { ok: false, why: cellsAsRead ? "it was removed by somebody else since you read the file" : `no cell ${path[1]}` };
        // As the keystrokes it amounts to, on what the cell says now: typing in it since the read is kept.
        const sourceAsRead = cellsAsRead?.find((cell) => cell.id === id)?.source;
        return { ok: notebook.setSource(id, joinText(edit.value), sourceAsRead), why: "the cell is being edited in its text" };
      }
      if (edit.op === "set" && path.length === 3 && path[2] === "cell_type") {
        const id = idAt(path[1]);
        const kind = edit.value;
        if (!id) return { ok: false, why: `no cell ${path[1]}` };
        if (kind !== "code" && kind !== "markdown" && kind !== "raw") return { ok: false, why: "cell_type is code, markdown or raw" };
        return { ok: notebook.setKind(id, kind) || cells.find((cell) => cell.id === id)?.kind === kind };
      }
      if (edit.op === "insert" && path.length === 1) {
        const value = (edit.value ?? {}) as Record<string, unknown>;
        const index = Math.max(0, Math.min(edit.index ?? cells.length, cells.length));
        const kind = value.cell_type === "markdown" || value.cell_type === "raw" ? value.cell_type : "code";
        // After the cell it was read as following, wherever that is now.
        const after = index === 0 ? undefined : (idAt(index - 1) ?? cells[Math.min(index, cells.length) - 1]?.id);
        const cellId = notebook.addCell(after, kind, joinText(value.source));
        return cellId ? { ok: true } : { ok: false, why: "the cell could not be added" };
      }
      if (edit.op === "remove" && path.length === 2) {
        const id = idAt(path[1]);
        if (!id) return { ok: false, why: `no cell ${path[1]}` };
        return { ok: notebook.removeCell(id), why: "a notebook keeps at least one cell" };
      }
      if (edit.op === "move" && path.length === 1) {
        const id = idAt(edit.from);
        if (!id || edit.to < 0) return { ok: false, why: "no such cell, or nowhere to move it" };
        // From where it is now to where the cell it was read beside is now.
        const from = cells.findIndex((cell) => cell.id === id);
        const beside = idAt(edit.to);
        const to = beside === undefined ? edit.to : cells.findIndex((cell) => cell.id === beside);
        if (to < 0 || to >= cells.length) return { ok: false, why: "no such cell, or nowhere to move it" };
        const by = to > from ? 1 : -1;
        for (let at = from; at !== to; at += by) if (!notebook.moveCell(id, by)) return { ok: false, why: "it could not be moved" };
        return { ok: true };
      }
    }
    const result = plain.edit([edit], "tutor");
    return { ok: result.ok, why: result.messages[0]?.replace(/^[^:]*: /, "") };
  };

  return {
    entry: where.entry,
    path: where.path,
    format: "notebook",
    text: () => where.text.toString(),
    describe: () => describeNotebook(notebook.cells),
    picture: where.picture,
    edit: (edits: DocEdit[], lastRead?: string): EditResult => {
      cellsAsRead = readOf(lastRead);
      const messages: string[] = [];
      let ok = true;
      for (const edit of edits) {
        const result = one(edit);
        notebook.flush();
        messages.push(`${edit.op} ${pathText(parsePath(edit.path ?? []))}: ${result.ok ? "done" : (result.why ?? "not done")}`);
        ok &&= result.ok;
      }
      return { ok, messages };
    },
    destroy: () => plain.destroy(),
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { readDescription, editsWhatItRead, fixWhileTyping, reshape } from "./tutor.harness";

declare namespace NotebookHandle {
  /**
   * an edit made against what the tutor read lands on the cell it read, by
   * id, though a cell was added in front since -- and keeps the typing made
   * in that cell since
   */
  export type EditsWhatItRead = Expect<
    Invoke<typeof editsWhatItRead, []>,
    "=",
    {
      outcome: { ok: true; messages: ["set cells[1].source: done"] };
      sources: ["# Top", "# Title\nSome words.", "import math\nx = 2\nprint('loaded')\nprint(x)", "y = x + 1"];
      same: true;
    }
  >;

  /** the tutor fixes a cell's code while the person types at its end: both are kept, and the file stays a notebook */
  export type FixWhileTyping = Expect<
    Invoke<typeof fixWhileTyping, []>,
    "=",
    {
      outcome: { ok: true; messages: ["set cells[1].source: done"] };
      source: "import math\nx = 2\nprint('loaded')\nprint(x)";
      same: true;
      valid: true;
    }
  >;

  /** a batch -- a cell added, one moved to the top, one removed, a kind changed, metadata set by path -- each against what the last left */
  export type Reshape = Expect<
    Invoke<typeof reshape, []>,
    "=",
    {
      ok: true;
      kinds: ["markdown", "markdown", "code"];
      sources: ["y = x + 1", "## Loading", "import math"];
      tags: ["setup"];
      valid: true;
    }
  >;

  /** what the tutor reads: every cell with its index, kind, run count, source and what it printed */
  export type Description = Expect<
    Invoke<typeof readDescription, []>,
    "=",
    "Notebook: 3 cells.\n\n[0] markdown (id intro)\n  # Title\n  Some words.\n\n[1] code [1] (id load)\n  import math\n  x = 1\n  print('loaded')\n  -> loaded\n\n[2] code [ ] (id plot)\n  y = x + 1"
  >;
}
