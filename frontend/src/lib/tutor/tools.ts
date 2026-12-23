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
 * asked with a board or a structured document on screen is offered that
 * kind's tools as well, and both kinds' when both are. A board or document
 * tool names the file it means by `file_path`, resolved against the
 * question's screen as the server resolves its reads (`screen-files.ts`).
 * The workspace's reads are carried out on the server and never reach this
 * file.
 */
import { boards, type BoardHandle } from "../editors/whiteboard/registry.svelte";
import { documents, type DocumentHandle } from "../documents/registry.svelte";
import type { DocEdit } from "../json/document";
import { Kernel, type Contents } from "../kernels/python";
import type { Workspace } from "../wsfs/";
import { CODE_TOOLS, carryOutOnCode, code } from "./code.svelte";
import { consent } from "./consent.svelte";
import { changesOf, filesForRun, linkFolders, placeOf, scratch, tutorPaths, type RunFile } from "./scratch";
import { BOARD_TOOLS, DOCUMENT_TOOLS, findHandle, type QuestionScreen } from "./screen-files";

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
  /**
   * Set on a read read back with the transcript whose result was kept by
   * reference (`backend/llms/tutor/kept.py`): `text` is only its first line,
   * and the rest is had again (`Conversation.remakeTool`).
   */
  by_reference?: boolean;
};

const fail = (text: string): ToolAnswer => ({ ok: false, text, images: [] });

/** Bytes of a data URL. */
const decodeDataUrl = (url: string) => {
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
const getTutorKernel = () =>
  (kernel ??= new Kernel(Kernel.Environment({ fs: Kernel.ReadWriteFileSystem(scratch(new Map())) })));

/**
 * A KERNEL FOR ONE RUN, over `files`, gone when the run is: `run_file`'s.
 *
 * NOT THE KEPT ONE REFILLED. The kernel's filesystem layer keeps a node for
 * every path it has seen, so files swapped underneath it between runs are
 * found where they no longer are, and the next run fails with "no such
 * file": it did on a file the run before had written. A fresh kernel costs
 * Pyodide's start, a few seconds, and makes "nothing a run does is kept"
 * true by construction.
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
export type RunOutcome = {
  /** Everything printed, and each result's text. */
  printout: string;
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
): Promise<RunOutcome> {
  if (among)
    return runOnce(among.files, async (once) => {
      if (among.setup) {
        const setupRun = await runIn(once, workspace, among.setup, "__setup__.py");
        if (setupRun.error) return { ...setupRun, error: `The run could not be set up: ${setupRun.error}` };
      }
      return runIn(once, workspace, code, among.path);
    });
  return runIn(getTutorKernel(), workspace, code, "tutor.py");
}

async function runIn(kernel: Kernel, workspace: Workspace, code: string, path: string): Promise<RunOutcome> {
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
    const { bytes, mime } = decodeDataUrl(url);
    const digest = await workspace.assets.put(bytes, mime, "figure");
    figures.push({ digest, url });
  }
  return { printout, error, figures };
}

async function viewBoard(workspace: Workspace, board: BoardHandle): Promise<ToolAnswer> {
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
 * tools. A board or document tool acts on the file its `file_path` names
 * among those on the question's `screen` (`findHandle`). Never rejects: a
 * tool that fails, or a call with nothing open to act on, answers `ok:
 * false` and says why.
 */
export async function carryOut(
  workspace: Workspace,
  name: string,
  input: Record<string, any>,
  screen: QuestionScreen,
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
        return fail(`${run.path} was not sent with the call, so it could not run.`);
      const outcome = runFiles
        ? await runPython(workspace, source as string, {
            path: place,
            files: runFiles.files,
            setup: linkFolders(Object.keys(run.folders ?? {})),
          })
        : await runPython(workspace, String(input.code ?? ""));
      const changes = runFiles ? changesOf(runFiles.before, runFiles.files, run.writable ?? []) : undefined;
      const writtenPaths = Object.keys(changes?.written_files ?? {});
      const lines = [
        outcome.printout ? `Printed:\n${tutorPaths(outcome.printout).slice(0, 8_000)}` : "Printed nothing.",
        outcome.error ? `Error: ${tutorPaths(outcome.error)}` : "",
        writtenPaths.length ? `It wrote: ${writtenPaths.join(", ")}` : "",
        changes?.deleted_files.length ? `It deleted: ${changes.deleted_files.join(", ")}` : "",
        run.left_out_paths?.length
          ? `Too large to send, so not there to import or open: ${run.left_out_paths.join(", ")}`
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

    if (DOCUMENT_TOOLS.has(name) || BOARD_TOOLS.has(name)) {
      const match = DOCUMENT_TOOLS.has(name)
        ? findHandle(screen, name, input, documents.all)
        : findHandle(screen, name, input, boards.all);
      if ("why" in match) return fail(match.why);
      if (name === "view_document") return viewDocument(workspace, match.handle as DocumentHandle);
      if (name === "view_board") return viewBoard(workspace, match.handle as BoardHandle);
      if (!CHANGE_TOOLS.has(name)) return fail(`${name} is answered by the server, not this page.`);
      const wrong = findMalformedInput(name, input);
      if (wrong) return fail(wrong);
      /** The card applies the change to this path: the file the call named (`ProposedAction.svelte`). */
      const path = match.path;
      if (!consent.changesWithoutAsking)
        return {
          ok: true,
          text:
            `Offered to the student as a card with Apply and Dismiss: nothing in ${path} has changed yet. ` +
            "If they apply it, you will see it in what is on their screen with their next message; until then, do not build on it.",
          images: [],
          data: { status: "proposed", path },
        };
      const result = await change(name, input, path);
      return {
        ok: result.ok,
        text: result.ok
          ? `${result.text}\n(Made at once: the student lets you change their files without asking.)`
          : result.text,
        images: [],
        data: { ...result.data, status: "applied", path },
      };
    }
    return fail(`Unknown tool: ${name}`);
  } catch (reason) {
    return fail(reason instanceof Error ? reason.message : String(reason));
  }
}

/**
 * The tools that change a document or board on screen. Like the code tools,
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
function findMalformedInput(name: string, input: Record<string, any>): string | undefined {
  const listKey = { edit_document: "edits", add_to_board: "items", update_board_items: "changes", delete_board_items: "ids" }[
    name
  ];
  if (listKey && (!Array.isArray(input[listKey]) || input[listKey].length === 0)) return `No ${listKey} were given.`;
  if (name === "update_desmos_graph" && !input.id) return "No graph id was given.";
  return undefined;
}

/** What a change did: what the tutor is told, and what its card shows. */
export type ChangeOutcome = { ok: boolean; text: string; data?: Record<string, unknown> };

/**
 * Make a change one of the {@link CHANGE_TOOLS} asks for, in the document or
 * board open here at `path` -- whichever of the open ones that is, not the
 * one in front: at once when the student lets the tutor, or when they press
 * Apply on its card. Never rejects.
 */
export async function change(name: string, input: Record<string, any>, path: string): Promise<ChangeOutcome> {
  try {
    if (name === "edit_document") {
      const handle = documents.all.find((one) => one.path === path);
      if (!handle) return { ok: false, text: `${path} is not open here.` };
      const outcome = await handle.edit(input.edits as DocEdit[]);
      return {
        ok: outcome.ok,
        text: `${outcome.messages.join("\n")}\n\nThe document now:\n${describeDocumentNow(handle)}`,
        data: { messages: outcome.messages },
      };
    }
    const board = boards.all.find((one) => one.path === path);
    if (!board) return { ok: false, text: `${path} is not open here.` };
    switch (name) {
      case "add_to_board": {
        const newItems = await board.add(input.items);
        return { ok: true, text: `Added: ${JSON.stringify(newItems)}`, data: { added_items: newItems } };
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
const describeDocumentNow = (handle: DocumentHandle) => {
  const text = handle.text();
  return `${handle.describe()}\n\nJSON:\n${text.length > 30_000 ? `${text.slice(0, 30_000)}\n…(cut)` : text}`;
};

async function storePicture(workspace: Workspace, picture: Blob | undefined, purpose: string) {
  if (!picture) return null;
  return workspace.assets.put(new Uint8Array(await picture.arrayBuffer()), "image/png", purpose);
}

async function viewDocument(workspace: Workspace, handle: DocumentHandle): Promise<ToolAnswer> {
  const digest = await storePicture(workspace, await handle.picture().catch(() => undefined), "document-view");
  return { ok: true, text: describeDocumentNow(handle), images: digest ? [digest] : [] };
}
