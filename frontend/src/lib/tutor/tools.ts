/**
 * The tutor's hands, in the browser.
 *
 * When the tutor uses a tool that needs the page -- the whiteboard, Python,
 * the student's editor -- the call arrives in the answer stream and is
 * carried out here; the result goes back to the server, which hands it to
 * the model and carries on. See the kits in `backend/llms/tutor/` --
 * `board.py`, `document.py`, `workspace.py`, `scratch.py` and `mounts.py` --
 * for the tools themselves, and `briefing.py` for which a question gets.
 *
 * Every question is offered the workspace tools (`code.svelte.ts`); one
 * asked with a board or a structured document open is offered that one's
 * tools as well. The workspace's reads are carried out on the server and
 * never reach this file.
 */
import { boards, type BoardHandle } from "../editors/whiteboard";
import { documents, type DocumentHandle } from "../documents/registry.svelte";
import type { DocEdit } from "../json/document";
import { Kernel, type Contents } from "../kernels/python";
import type { Workspace } from "../wsfs/";
import { CODE_TOOLS, carryOutOnCode, code } from "./code.svelte";
import { consent } from "./consent.svelte";
import { changesOf, filesForRun, linkFolders, placeOf, scratch, tutorPaths, type RunFile } from "./scratch";

/** What a tool did, as it goes back to the server and on to the model. */
export type ToolAnswer = {
  /** False when the tool could not do what was asked; `text` then says why. */
  ok: boolean;
  /** What the model is told. */
  text: string;
  /** sha256 of pictures the model should see, already stored. */
  images: string[];
  /** Kept with the answer for the panel to draw from, such as a run's figures. */
  data?: Record<string, unknown> | null;
};

const failure = (text: string): ToolAnswer => ({ ok: false, text, images: [] });

/** Bytes of a data URL. */
const bytesOf = (url: string) => {
  const [head, body] = url.split(",", 2);
  const mime = head.match(/data:([^;]+)/)?.[1] ?? "image/png";
  const raw = atob(body);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return { bytes, mime };
};

/**
 * ITS OWN KERNEL, never mounted on the student's workspace: the tutor's code
 * must never be able to change the student's files, which is exactly what
 * the workspace's kernels are mounted on. Its filesystem is an empty folder
 * in memory. Made the first time `run_python` needs it and kept, so the
 * second figure does not wait for Pyodide again.
 */
let kernel: Kernel | undefined;
const tutorKernel = () =>
  (kernel ??= new Kernel(Kernel.Environment({ fs: Kernel.ReadWriteFileSystem(scratch(new Map())) })));

/**
 * A KERNEL FOR ONE RUN, over `files`, gone when the run is: `run_file`'s.
 *
 * NOT THE KEPT ONE REFILLED. The kernel's filesystem layer keeps a node for
 * every path it has seen, so files swapped underneath it between runs are
 * found where they no longer are -- a run's own `__init__.py`, written into
 * the top folder, fails the next run with "no such file". A fresh kernel
 * costs Pyodide's start, a few seconds, and makes "nothing a run does is
 * kept" true by construction.
 */
const runOnce = async <T>(files: Map<string, Contents>, work: (kernel: Kernel) => Promise<T>) => {
  const once = new Kernel(Kernel.Environment({ fs: Kernel.ReadWriteFileSystem(scratch(files)) }));
  try {
    return await work(once);
  } finally {
    once.dispose();
  }
};

const RUN_LIMIT_MS = 90_000;

/** What the tutor's Python did. */
export type Ran = {
  /** Everything printed, and each result's text. */
  printed: string;
  /** `Name: message` of the exception that stopped it, if one did. */
  error?: string;
  /** Each figure, stored: its sha256 (the figure's id) and a data URL. */
  figures: { digest: string; url: string }[];
};

/**
 * Run the tutor's Python and keep its figures.
 *
 * In a kernel of the tutor's own, which cannot see the student's files.
 * For `run_file`, a kernel made for the one run, over a copy of them that is
 * thrown away with it (`runOnce`).
 * Interrupted after 90 seconds. Each figure is stored in the workspace's
 * assets before this resolves.
 */
export async function runPython(
  workspace: Workspace,
  code: string,
  /**
   * For `run_file`: where `code` is, every file to run it among, and
   * Python to run first in the same kernel (`linkFolders`).
   */
  among?: { path: string; files: Map<string, Contents>; setup?: string },
): Promise<Ran> {
  if (among)
    return runOnce(among.files, async (once) => {
      if (among.setup) {
        const setupRun = await ranIn(once, workspace, among.setup, "__setup__.py");
        if (setupRun.error) return { ...setupRun, error: `The run could not be set up: ${setupRun.error}` };
      }
      return ranIn(once, workspace, code, among.path);
    });
  return ranIn(tutorKernel(), workspace, code, "tutor.py");
}

async function ranIn(kernel: Kernel, workspace: Workspace, code: string, path: string): Promise<Ran> {
  const job = kernel.run({ code, path });
  const timer = setTimeout(() => job.interrupt(), RUN_LIMIT_MS);
  let outputs;
  try {
    outputs = await job.result;
  } finally {
    clearTimeout(timer);
  }
  let printout = "";
  let error: string | undefined;
  const pictures: string[] = [];
  for (const output of outputs) {
    const o = output as any;
    if (o.output_type === "stream") printout += [o.text].flat().join("");
    else if (o.output_type === "execute_result")
      printout += [o.data?.["text/plain"] ?? ""].flat().join("") + "\n";
    else if (o.output_type === "display_data") {
      const url = o.data?.["image/png"] ?? o.data?.["image/gif"];
      if (typeof url === "string") pictures.push(url);
    } else if (o.output_type === "error")
      error = `${o.ename}: ${o.evalue}`;
  }
  const figures = [];
  for (const url of pictures) {
    const { bytes, mime } = bytesOf(url);
    const digest = await workspace.assets.put(bytes, mime, "figure");
    figures.push({ digest, url });
  }
  return { printed: printout, error, figures };
}

async function lookAt(workspace: Workspace, board: BoardHandle): Promise<ToolAnswer> {
  const summary = board.summary();
  const picture = await board.picture();
  const images: string[] = [];
  if (picture) {
    const bytes = new Uint8Array(await picture.arrayBuffer());
    images.push(await workspace.assets.put(bytes, "image/png", "board-view"));
  }
  return {
    ok: true,
    text: `The board now (JSON):\n${JSON.stringify(summary)}`,
    images,
  };
}

/**
 * Carry out one tool call the tutor made, against what is open in this tab:
 * `run_python`, the workspace's code tools, the document tools, or the board
 * tools. Never rejects: a tool that fails, or a call with nothing open to act
 * on, answers `ok: false` and says why.
 */
export async function carryOut(
  workspace: Workspace,
  name: string,
  input: Record<string, any>,
): Promise<ToolAnswer> {
  try {
    if (CODE_TOOLS.has(name))
      return await carryOutOnCode(code.current, name, input, consent.changesWithoutAsking);

    if (name === "run_python" || name === "run_file") {
      const run = input as RunFile;
      const runFiles = name === "run_file" ? filesForRun(run) : undefined;
      const folder = name === "run_file" ? `/${String(run.path).split("/")[1] ?? ""}` : "";
      const place = runFiles ? `${placeOf(folder)}/${String(run.path).slice(folder.length + 1)}` : "";
      const source = runFiles?.files.get(place);
      if (runFiles && typeof source !== "string")
        return failure(`${run.path} was not sent with the call, so it could not run.`);
      const outcome = runFiles
        ? await runPython(workspace, source as string, {
            path: place,
            files: runFiles.files,
            setup: linkFolders(Object.keys(run.folders ?? {})),
          })
        : await runPython(workspace, String(input.code ?? ""));
      const changes = runFiles ? changesOf(runFiles.before, runFiles.files, run.writable ?? []) : undefined;
      const writtenPaths = Object.keys(changes?.written ?? {});
      const lines = [
        outcome.printed ? `Printed:\n${tutorPaths(outcome.printed).slice(0, 8_000)}` : "Printed nothing.",
        outcome.error ? `Error: ${tutorPaths(outcome.error)}` : "",
        writtenPaths.length ? `It wrote: ${writtenPaths.join(", ")}` : "",
        changes?.deleted.length ? `It deleted: ${changes.deleted.join(", ")}` : "",
        run.left_out?.length
          ? `Too large to send, so not there to import or open: ${run.left_out.join(", ")}`
          : "",
        outcome.figures.length
          ? `Figures (shown to the student; add one to the board with add_to_board kind "image"): ${outcome.figures
              .map((f, i) => `figure ${i + 1} id=${f.digest}`)
              .join(", ")}`
          : "No figures.",
      ];
      return {
        ok: outcome.error === undefined,
        text: lines.filter(Boolean).join("\n"),
        images: outcome.figures.map((f) => f.digest),
        data: { figures: outcome.figures.map((f) => f.digest), ...(changes ?? {}) },
      };
    }

    if (name === "view_document") {
      const handle = documents.current;
      return handle ? lookAtDocument(workspace, handle) : failure("No document is open right now.");
    }
    if (name === "view_board") {
      const board = boards.current;
      return board ? lookAt(workspace, board) : failure("No whiteboard is open right now.");
    }
    if (CHANGE_TOOLS.has(name)) {
      const open = name === "edit_document" ? documents.current : boards.current;
      if (!open) return failure(`No ${name === "edit_document" ? "document" : "whiteboard"} is open right now.`);
      const wrong = malformed(name, input);
      if (wrong) return failure(wrong);
      if (!consent.changesWithoutAsking)
        return {
          ok: true,
          text:
            `Offered to the student as a card with Apply and Dismiss: nothing in ${open.path} has changed yet. ` +
            "If they apply it, you will see it in what is open with their next message; until then, do not build on it.",
          images: [],
          data: { status: "proposed", path: open.path },
        };
      const result = await change(name, input, open.path);
      return {
        ok: result.ok,
        text: result.ok
          ? `${result.text}\n(Made at once: the student lets you change their files without asking.)`
          : result.text,
        images: [],
        data: { ...result.data, status: "applied", path: open.path },
      };
    }
    return failure(`Unknown tool: ${name}`);
  } catch (reason) {
    return failure(reason instanceof Error ? reason.message : String(reason));
  }
}

/**
 * The tools that change the open document or board. Like the code tools,
 * each is offered to the student as a card (`ProposedAction.svelte`) unless
 * they let the tutor change their files without asking (`consent.svelte.ts`).
 */
export const CHANGE_TOOLS = new Set([
  "edit_document",
  "add_to_board",
  "update_board_items",
  "delete_board_items",
  "update_desmos_graph",
]);

/** Why a change tool's input cannot be carried out, before anyone is asked; `undefined` when it can. */
function malformed(name: string, input: Record<string, any>): string | undefined {
  const listKey = { edit_document: "edits", add_to_board: "items", update_board_items: "changes", delete_board_items: "ids" }[
    name
  ];
  if (listKey && (!Array.isArray(input[listKey]) || input[listKey].length === 0)) return `No ${listKey} were given.`;
  if (name === "update_desmos_graph" && !input.id) return "No graph id was given.";
  return undefined;
}

/** What a change did: what the tutor is told, and what its card shows. */
export type Changed = { ok: boolean; text: string; data?: Record<string, unknown> };

/**
 * Make a change one of the {@link CHANGE_TOOLS} asks for, in the document or
 * board open here at `path`: at once when the student lets the tutor, or when
 * they press Apply on its card. Never rejects.
 */
export async function change(name: string, input: Record<string, any>, path: string): Promise<Changed> {
  try {
    if (name === "edit_document") {
      const handle = documents.current;
      if (!handle || handle.path !== path) return { ok: false, text: `${path} is not open here.` };
      const outcome = await handle.edit(input.edits as DocEdit[]);
      return {
        ok: outcome.ok,
        text: `${outcome.messages.join("\n")}\n\nThe document now:\n${documentNow(handle)}`,
        data: { said: outcome.messages },
      };
    }
    const board = boards.current;
    if (!board || board.path !== path) return { ok: false, text: `${path} is not open here.` };
    switch (name) {
      case "add_to_board": {
        const newItems = await board.add(input.items);
        return { ok: true, text: `Added: ${JSON.stringify(newItems)}`, data: { made: newItems } };
      }
      case "update_board_items": {
        const missing = board.update(input.changes);
        return missing.length ? { ok: false, text: `No such items: ${missing.join(", ")}` } : { ok: true, text: "Changed." };
      }
      case "delete_board_items": {
        const missing = board.remove(input.ids);
        return {
          ok: true,
          text: missing.length ? `Removed; these were already gone: ${missing.join(", ")}` : "Removed.",
        };
      }
      case "update_desmos_graph": {
        const { id, ...graph } = input;
        const now = await board.editGraph(String(id), graph);
        return { ok: true, text: `The graph now: ${JSON.stringify(now)}` };
      }
    }
    return { ok: false, text: `Not a change: ${name}` };
  } catch (reason) {
    return { ok: false, text: reason instanceof Error ? reason.message : String(reason) };
  }
}

/** A document's text and description, as the model reads them after a change. */
const documentNow = (handle: DocumentHandle) => {
  const text = handle.text();
  return `${handle.describe()}\n\nJSON:\n${text.length > 30_000 ? `${text.slice(0, 30_000)}\n…(cut)` : text}`;
};

async function storedPicture(workspace: Workspace, picture: Blob | undefined, purpose: string) {
  if (!picture) return null;
  return workspace.assets.put(new Uint8Array(await picture.arrayBuffer()), "image/png", purpose);
}

async function lookAtDocument(workspace: Workspace, handle: DocumentHandle): Promise<ToolAnswer> {
  const digest = await storedPicture(workspace, await handle.picture().catch(() => undefined), "document-view");
  return { ok: true, text: documentNow(handle), images: digest ? [digest] : [] };
}

/** What goes along with a question while a structured document -- and no board -- is open. */
export async function documentShown(workspace: Workspace) {
  const handle = documents.current;
  if (!handle) return undefined;
  const picture = await handle.picture().catch(() => undefined);
  return {
    entry: handle.entry,
    path: handle.path,
    format: handle.format,
    text: handle.text().slice(0, 400_000),
    description: handle.describe().slice(0, 100_000),
    picture: await storedPicture(workspace, picture, "document-view").catch(() => null),
  };
}

/** What goes along with a question while a board is open. */
export async function boardShown(workspace: Workspace) {
  const board = boards.current;
  if (!board) return undefined;
  const summary = board.summary();
  const picture = await board.picture().catch(() => undefined);
  const digest = picture
    ? await workspace.assets.put(new Uint8Array(await picture.arrayBuffer()), "image/png", "board-view")
    : null;
  return { entry: board.entry, path: board.path, summary, picture: digest };
}
