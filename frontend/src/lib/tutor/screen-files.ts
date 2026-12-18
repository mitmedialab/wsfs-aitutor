/**
 * The files on the person's screen as a question goes, and which of them a
 * tutor's tool means.
 *
 * EVERY FILE ON SCREEN GOES, side-by-side panels included, each once
 * (`buildFilesOnScreen`): a file in the text editor by what its editor
 * shows of it, the tutor reading the file itself at the question's
 * snapshot; a whiteboard or a structured document -- a deck, a beat, a
 * notebook, a JSON file -- as itself, its items or its text as they are on
 * screen and a picture of it, stored and named by its hash. Each says which
 * runs its terminal is showing. The server tells the tutor about each
 * (`backend/llms/tutor/screen.py`).
 *
 * MORE THAN ONE BOARD OR DOCUMENT CAN BE ON SCREEN, so a tool that acts on
 * one names it by `file_path`; with none, it means the only one of its kind
 * on screen, else the focused one if it is of that kind, and otherwise it
 * fails, naming the ones it could mean (`resolveFilePath`). The server
 * resolves its reads the same way, with the same words
 * (`resolve_file_path` in `screen.py`), so a read there and a change here
 * named alike reach the same file. What is resolved against is the
 * question's screen (`QuestionScreen`), not whatever is in front now: the
 * tutor was told about that one.
 *
 * Free of any editor at runtime -- the handles come in -- so the chat can
 * import it cheaply, and its tests need no page.
 */
import type { BoardHandle } from "../editors/whiteboard/registry.svelte";
import type { DocumentHandle } from "../documents/registry.svelte";
import type { ScreenFile } from "../wsfs/";

/** `EditorView.kind` of a file in the text editor: the server reads it at the snapshot. */
export const CODE = "code";
/** `EditorView.kind` of a whiteboard. */
export const BOARD = "board";

/** The most of a board's items, as JSON, a question carries (`EditorView.model_text`). */
export const MOST_MODEL_TEXT = 1_000_000;
/** The most of a document's JSON text a question carries. */
export const MOST_DOCUMENT_TEXT = 400_000;
/** The most of a document's description a question carries. */
export const MOST_DESCRIPTION = 100_000;
/** The most of what a text editor shows of its file a question carries. */
export const MOST_VISIBLE_REGION = 500;
/** The most runs a file on screen names. */
export const MOST_EXECUTIONS = 50;

/**
 * What a question's tools act on: the boards and the structured documents
 * on its screen, by path, in screen order, and the file in focus.
 */
export type QuestionScreen = {
  boardPaths: string[];
  documentPaths: string[];
  focusedPath?: string;
};

/** The screen `files` describe: the boards and documents among them, each once, in screen order. */
export const buildQuestionScreen = (files: readonly ScreenFile[], focusedPath?: string): QuestionScreen => {
  const entries = new Set<string>();
  const boardPaths: string[] = [];
  const documentPaths: string[] = [];
  for (const file of files) {
    if (file.editor.kind === CODE || entries.has(file.entry)) continue;
    entries.add(file.entry);
    (file.editor.kind === BOARD ? boardPaths : documentPaths).push(file.path);
  }
  return { boardPaths, documentPaths, ...(focusedPath ? { focusedPath } : {}) };
};

/** A path a tool means, or why there is none. */
export type Resolution = { path: string } | { why: string };

/**
 * The path of the board or document a tool means, among `paths` (those of
 * its kind on screen, in screen order), or why there is none.
 *
 * Named (`filePath`): that one, by its whole path or, when exactly one
 * matches, by the end of it (`deck.cards` for `week-1/deck.cards`). Not
 * named: the only one on screen, else the focused one if it is of this
 * kind; otherwise none, naming the ones it could be.
 *
 * WORD FOR WORD WHAT THE SERVER DOES (`resolve_file_path` in
 * `backend/llms/tutor/screen.py`): change one, change both.
 */
export const resolveFilePath = (
  paths: readonly string[],
  noun: string,
  filePath: unknown,
  focusedPath: string | undefined,
): Resolution => {
  const pathList = paths.join(", ");
  if (paths.length === 0) return { why: `No ${noun} is on their screen.` };
  let name = typeof filePath === "string" ? filePath.trim() : "";
  while (name.startsWith("./")) name = name.slice(2);
  name = name.replace(/^\/+|\/+$/g, "");
  if (!name) {
    if (paths.length === 1) return { path: paths[0] };
    if (focusedPath !== undefined && paths.includes(focusedPath)) return { path: focusedPath };
    return { why: `More than one ${noun} is on their screen: ${pathList}. Name the one you mean with file_path.` };
  }
  if (paths.includes(name)) return { path: name };
  const endMatches = paths.filter((path) => path.endsWith(`/${name}`));
  if (endMatches.length === 1) return { path: endMatches[0] };
  if (endMatches.length > 1)
    return {
      why: `More than one ${noun} on their screen is called ${name}: ${endMatches.join(", ")}. Give its whole path as file_path.`,
    };
  return { why: `${name} is not a ${noun} on their screen. On their screen: ${pathList}.` };
};

/** The tools that act on a board: each takes `file_path`. */
export const BOARD_TOOLS = new Set([
  "read_board",
  "view_board",
  "add_to_board",
  "update_board_items",
  "delete_board_items",
  "update_desmos_graph",
]);

/** The tools that act on a structured document: each takes `file_path`. */
export const DOCUMENT_TOOLS = new Set(["read_document", "view_document", "edit_document"]);

/**
 * The open handle a board or document tool's call means: resolved against
 * the question's `screen` by its `file_path`, then found among `handles`
 * (the registry's open ones, `boards.all` or `documents.all`) by that path.
 * Why not, when the call names nothing on that screen or the file has been
 * closed since.
 */
export const findHandle = <Handle extends { path: string }>(
  screen: QuestionScreen,
  tool: string,
  input: Record<string, unknown>,
  handles: readonly Handle[],
): { handle: Handle; path: string } | { why: string } => {
  const onBoard = BOARD_TOOLS.has(tool);
  const resolution = resolveFilePath(
    onBoard ? screen.boardPaths : screen.documentPaths,
    onBoard ? "whiteboard" : "document",
    input.file_path,
    screen.focusedPath,
  );
  if ("why" in resolution) return resolution;
  const handle = handles.find((one) => one.path === resolution.path);
  return handle ? { handle, path: resolution.path } : { why: `${resolution.path} is no longer open here.` };
};

/** What `buildFilesOnScreen` reads each file on screen from. */
export type ScreenSources = {
  /** The open board showing `entry`, when one is registered (`boards.all`). */
  boardOf: (entry: string) => BoardHandle | undefined;
  /** The open structured document showing `entry`, when one is registered (`documents.all`). */
  documentOf: (entry: string) => DocumentHandle | undefined;
  /** Whether `path` is a board's, whose items only its open board can give. */
  isBoardPath: (path: string) => boolean;
  /** What the text editor shows of `entry`: the lines in view, the cursor, a selection. */
  visibleRegionOf: (entry: string) => string | undefined;
  /** The runs `entry`'s terminal is showing, by transaction. */
  executionIdsOf: (entry: string) => string[];
  /** Store a picture as one of the workspace's loose blobs: its sha256. */
  storePicture: (picture: Blob, purpose: string) => Promise<string>;
};

/** A board's items as JSON, as many of them as fit in {@link MOST_MODEL_TEXT}. */
export const boardModelText = (summary: { items?: unknown[] } & Record<string, unknown>): string => {
  let text = JSON.stringify(summary);
  let items = summary.items ?? [];
  while (text.length > MOST_MODEL_TEXT && items.length > 0) {
    items = items.slice(0, Math.floor((items.length * MOST_MODEL_TEXT) / text.length));
    text = JSON.stringify({ ...summary, items });
  }
  return text;
};

/** A picture stored, or null when none could be taken or stored. Never rejects. */
const storeQuietly = async (
  take: () => Promise<Blob | undefined>,
  sources: ScreenSources,
  purpose: string,
): Promise<string | null> => {
  try {
    const picture = await take();
    return picture ? await sources.storePicture(picture, purpose) : null;
  } catch {
    return null;
  }
};

/**
 * Every file on screen as a question sends it (`UserQuery.files_on_screen`),
 * each once, in screen order. A board or a structured document goes as
 * itself, with its picture taken now and stored, all of them at once; a
 * board whose editor has not registered yet is left out, having nothing yet
 * to say; anything else goes as a file in the text editor. Never rejects.
 */
export const buildFilesOnScreen = async (
  visible: readonly { entry: string; path: string }[],
  sources: ScreenSources,
): Promise<ScreenFile[]> => {
  const entries = new Set<string>();
  const files = visible.flatMap((one): Promise<ScreenFile>[] => {
    if (entries.has(one.entry)) return [];
    entries.add(one.entry);
    const execution_ids = sources.executionIdsOf(one.entry).slice(0, MOST_EXECUTIONS);
    /** What is in it is read now, as they asked; only the picture is waited for. */
    const board = sources.boardOf(one.entry);
    if (board) {
      const model_text = boardModelText(board.summary());
      return [
        storeQuietly(() => board.picture(), sources, "board-view").then((picture_sha256) => ({
          entry: one.entry,
          path: one.path,
          editor: { kind: BOARD, execution_ids, model_text, picture_sha256 },
        })),
      ];
    }
    if (sources.isBoardPath(one.path)) return [];
    const document = sources.documentOf(one.entry);
    if (document) {
      const model_text = document.text().slice(0, MOST_DOCUMENT_TEXT);
      const description = document.describe().slice(0, MOST_DESCRIPTION);
      return [
        storeQuietly(() => document.picture(), sources, "document-view").then((picture_sha256) => ({
          entry: one.entry,
          path: one.path,
          editor: { kind: document.format, execution_ids, model_text, description, picture_sha256 },
        })),
      ];
    }
    const region = sources.visibleRegionOf(one.entry);
    return [
      Promise.resolve({
        entry: one.entry,
        path: one.path,
        editor: { kind: CODE, execution_ids, visible_region: region?.slice(0, MOST_VISIBLE_REGION) ?? null },
      }),
    ];
  });
  return Promise.all(files);
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `screen-files.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { buildFromScreen, buildFiles, findHandleFor, resolveBoardPath } from "./screen-files.harness";

declare namespace resolveFilePath {
  /** the one named, by its whole path or the end of it; else the only one; else the focused one; else why not */
  export type PathResolution = Table<
    typeof resolveBoardPath,
    [
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "graphs.board", focusedPath: null], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "./week-1/algebra.board", focusedPath: null], expected: { path: "week-1/algebra.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "/graphs.board", focusedPath: null], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "algebra.board", focusedPath: null], expected: { path: "week-1/algebra.board" }],
      [args: [paths: ["graphs.board"], filePath: null, focusedPath: "main.py"], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "", focusedPath: "graphs.board"], expected: { path: "graphs.board" }],
      [
        args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: null, focusedPath: "main.py"],
        expected: { why: "More than one whiteboard is on their screen: week-1/algebra.board, graphs.board. Name the one you mean with file_path." },
      ],
      [
        args: [paths: ["week-1/algebra.board", "week-2/algebra.board"], filePath: "algebra.board", focusedPath: null],
        expected: {
          why: "More than one whiteboard on their screen is called algebra.board: week-1/algebra.board, week-2/algebra.board. Give its whole path as file_path.";
        },
      ],
      [
        args: [paths: ["graphs.board"], filePath: "geometry.board", focusedPath: null],
        expected: { why: "geometry.board is not a whiteboard on their screen. On their screen: graphs.board." },
      ],
      [args: [paths: [], filePath: null, focusedPath: null], expected: { why: "No whiteboard is on their screen." }],
    ]
  >;
}

declare namespace buildQuestionScreen {
  /** the boards and the documents, each once, in screen order; text files are not among them */
  export type FromFiles = Table<
    typeof buildFromScreen,
    [
      [
        args: [
          files: [["e1", "main.py", "code"], ["e2", "left.board", "board"], ["e3", "deck.cards", "cards"], ["e4", "right.board", "board"], ["e2", "left.board", "board"]],
          focusedPath: "deck.cards",
        ],
        expected: { boardPaths: ["left.board", "right.board"]; documentPaths: ["deck.cards"]; focusedPath: "deck.cards" },
      ],
      [args: [files: [["e1", "main.py", "code"]], focusedPath: null], expected: { boardPaths: []; documentPaths: [] }],
    ]
  >;
}

declare namespace findHandle {
  /**
   * A board or document tool reaches the open handle its `file_path` names
   * on the question's screen, not the one in front now; with none named,
   * the only one, or the focused one.
   */
  export type FoundHandle = Table<
    typeof findHandleFor,
    [
      /** two boards side by side, the deck focused: a board tool names the board it means */
      [args: [tool: "add_to_board", filePath: "right.board", open: ["left.board", "right.board", "deck.cards"]], expected: { path: "right.board" }],
      [
        args: [tool: "view_board", filePath: null, open: ["left.board", "right.board", "deck.cards"]],
        expected: { why: "More than one whiteboard is on their screen: left.board, right.board. Name the one you mean with file_path." },
      ],
      /** the only document on screen, whatever is focused */
      [args: [tool: "edit_document", filePath: null, open: ["left.board", "right.board", "deck.cards"]], expected: { path: "deck.cards" }],
      [
        args: [tool: "edit_document", filePath: "left.board", open: ["left.board", "right.board", "deck.cards"]],
        expected: { why: "left.board is not a document on their screen. On their screen: deck.cards." },
      ],
      /** closed since the question was asked */
      [args: [tool: "update_board_items", filePath: "left.board", open: ["right.board", "deck.cards"]], expected: { why: "left.board is no longer open here." }],
      /** open here, but not on the question's screen */
      [
        args: [tool: "delete_board_items", filePath: "other.board", open: ["left.board", "right.board", "other.board"]],
        expected: { why: "other.board is not a whiteboard on their screen. On their screen: left.board, right.board." },
      ],
    ]
  >;
}

declare namespace buildFilesOnScreen {
  /**
   * Each file on screen once: a text file by what its editor shows, a board
   * by its items and picture, a document by its text, description and
   * picture; a board not yet drawn is left out. Every one names its runs.
   */
  export type BuiltFiles = Table<
    typeof buildFiles,
    [
      [
        args: [],
        expected: [
          { entry: "e1"; path: "main.py"; editor: { kind: "code"; execution_ids: ["R-1"]; visible_region: "cursor on line 2" } },
          {
            entry: "e2";
            path: "left.board";
            editor: { kind: "board"; execution_ids: []; model_text: '{"items":[{"id":"shape:a","type":"math"}]}'; picture_sha256: "sha-board-view" };
          },
          {
            entry: "e3";
            path: "deck.cards";
            editor: { kind: "cards"; execution_ids: []; model_text: '{"cards":[]}'; description: "Deck: Cells"; picture_sha256: null };
          },
          { entry: "e5"; path: "notes.md"; editor: { kind: "code"; execution_ids: []; visible_region: null } },
        ],
      ],
    ]
  >;
}
