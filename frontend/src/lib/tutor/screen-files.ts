/**
 * The files on the person's screen as a question goes, and which of them a
 * tutor's tool means.
 *
 * EVERY FILE ON SCREEN GOES, side-by-side panels included, each once
 * (`buildFilesOnScreen`): a file in the text editor by what its editor
 * shows of it, the tutor reading the file itself at the question's
 * snapshot; a structured document -- a deck, a beat, a notebook, a
 * whiteboard, a JSON file -- as itself, its text as it is on screen and a
 * picture of it, stored and named by its hash. Each says which runs its
 * terminal is showing. The server tells the tutor about each
 * (`backend/llms/tutor/screen.py`).
 *
 * MORE THAN ONE DOCUMENT CAN BE ON SCREEN, so a tool that acts on one names
 * it by `file_path`; with none, it means the only one on screen, else the
 * focused one if it is a document, and otherwise it fails, naming the ones
 * it could mean (`resolveFilePath`). What is resolved against is the
 * question's screen (`QuestionScreen`), not whatever is in front now: the
 * tutor was told about that one.
 *
 * Free of any editor at runtime -- the handles come in -- so the chat can
 * import it cheaply, and its tests need no page.
 */
import type { DocumentHandle } from "../documents/registry.svelte";
import type { ScreenFile } from "../wsfs/";

/** `EditorView.kind` of a file in the text editor: the server reads it at the snapshot. */
export const CODE = "code";

/** The most of a document's JSON text a question carries (`EditorView.model_text`). */
export const MOST_DOCUMENT_TEXT = 400_000;
/** The most of a document's description a question carries. */
export const MOST_DESCRIPTION = 100_000;
/** The most of what a text editor shows of its file a question carries. */
export const MOST_VISIBLE_REGION = 500;
/** The most runs a file on screen names. */
export const MOST_EXECUTIONS = 50;

/** What a question's document tools act on: the documents on its screen, by path, in screen order, and the file in focus. */
export type QuestionScreen = { documentPaths: string[]; focusedPath?: string };

/** The screen `files` describe: the documents among them, each once, in screen order. */
export const buildQuestionScreen = (files: readonly ScreenFile[], focusedPath?: string): QuestionScreen => ({
  documentPaths: [...new Map(files.filter((one) => one.editor.kind !== CODE).map((one) => [one.entry, one.path])).values()],
  ...(focusedPath ? { focusedPath } : {}),
});

/** A path a tool means, or why there is none. */
export type Resolution = { path: string } | { why: string };

/**
 * The path of the document a tool means, among `paths` (those on screen, in
 * screen order), or why there is none.
 *
 * Named (`filePath`): that one, by its whole path or, when exactly one
 * matches, by the end of it (`deck.cards` for `week-1/deck.cards`). Not
 * named: the only one on screen, else the focused one if it is a document;
 * otherwise none, naming the ones it could be.
 */
export const resolveFilePath = (
  paths: readonly string[],
  filePath: unknown,
  focusedPath: string | undefined,
): Resolution => {
  const pathList = paths.join(", ");
  if (paths.length === 0) return { why: `No document is on their screen.` };
  let name = typeof filePath === "string" ? filePath.trim() : "";
  while (name.startsWith("./")) name = name.slice(2);
  name = name.replace(/^\/+|\/+$/g, "");
  if (!name) {
    if (paths.length === 1) return { path: paths[0] };
    if (focusedPath !== undefined && paths.includes(focusedPath)) return { path: focusedPath };
    return { why: `More than one document is on their screen: ${pathList}. Name the one you mean with file_path.` };
  }
  if (paths.includes(name)) return { path: name };
  const endMatches = paths.filter((path) => path.endsWith(`/${name}`));
  if (endMatches.length === 1) return { path: endMatches[0] };
  if (endMatches.length > 1)
    return {
      why: `More than one document on their screen is called ${name}: ${endMatches.join(", ")}. Give its whole path as file_path.`,
    };
  return { why: `${name} is not a document on their screen. On their screen: ${pathList}.` };
};

/** The tools carried out here on a structured document: each takes `file_path`. */
export const DOCUMENT_TOOLS = new Set(["view_document", "edit_document"]);

/**
 * The open handle a document tool's call means: resolved against the
 * question's `screen` by its `file_path`, then found among `handles` (the
 * open ones, `documents.all`) by that path. Why not, when the call names
 * nothing on that screen or the file has been closed since.
 */
export const findHandle = <Handle extends { path: string }>(
  screen: QuestionScreen,
  input: Record<string, unknown>,
  handles: readonly Handle[],
): { handle: Handle } | { why: string } => {
  const resolution = resolveFilePath(screen.documentPaths, input.file_path, screen.focusedPath);
  if ("why" in resolution) return resolution;
  const handle = handles.find((one) => one.path === resolution.path);
  return handle ? { handle } : { why: `${resolution.path} is no longer open here.` };
};

/** What `buildFilesOnScreen` reads each file on screen from. */
export type ScreenSources = {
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
 * each once, in screen order. A structured document goes as itself, with its
 * picture taken now and stored, all of them at once; a whiteboard whose
 * editor has not registered yet is left out, having nothing yet to say;
 * anything else goes as a file in the text editor. Never rejects.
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
    const document = sources.documentOf(one.entry);
    if (document) {
      /** What is in it is read now, as they asked; only the picture is waited for. */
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
    if (sources.isBoardPath(one.path)) return [];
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
import type { buildFromScreen, buildFiles, findHandleFor, resolvePath } from "./screen-files.harness";

declare namespace resolveFilePath {
  /** the one named, by its whole path or the end of it; else the only one; else the focused one; else why not */
  export type PathResolution = Table<
    typeof resolvePath,
    [
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "graphs.board", focusedPath: null], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "./week-1/algebra.board", focusedPath: null], expected: { path: "week-1/algebra.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "/graphs.board", focusedPath: null], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "algebra.board", focusedPath: null], expected: { path: "week-1/algebra.board" }],
      [args: [paths: ["graphs.board"], filePath: null, focusedPath: "main.py"], expected: { path: "graphs.board" }],
      [args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: "", focusedPath: "graphs.board"], expected: { path: "graphs.board" }],
      [
        args: [paths: ["week-1/algebra.board", "graphs.board"], filePath: null, focusedPath: "main.py"],
        expected: { why: "More than one document is on their screen: week-1/algebra.board, graphs.board. Name the one you mean with file_path." },
      ],
      [
        args: [paths: ["week-1/algebra.board", "week-2/algebra.board"], filePath: "algebra.board", focusedPath: null],
        expected: {
          why: "More than one document on their screen is called algebra.board: week-1/algebra.board, week-2/algebra.board. Give its whole path as file_path.";
        },
      ],
      [
        args: [paths: ["graphs.board"], filePath: "geometry.board", focusedPath: null],
        expected: { why: "geometry.board is not a document on their screen. On their screen: graphs.board." },
      ],
      [args: [paths: [], filePath: null, focusedPath: null], expected: { why: "No document is on their screen." }],
    ]
  >;
}

declare namespace buildQuestionScreen {
  /** the documents, boards among them, each once, in screen order; text files are not */
  export type FromFiles = Table<
    typeof buildFromScreen,
    [
      [
        args: [
          files: [["e1", "main.py", "code"], ["e2", "left.board", "board"], ["e3", "deck.cards", "cards"], ["e4", "right.board", "board"], ["e2", "left.board", "board"]],
          focusedPath: "deck.cards",
        ],
        expected: { documentPaths: ["left.board", "deck.cards", "right.board"]; focusedPath: "deck.cards" },
      ],
      [args: [files: [["e1", "main.py", "code"]], focusedPath: null], expected: { documentPaths: [] }],
    ]
  >;
}

declare namespace findHandle {
  /**
   * A document tool reaches the open handle its `file_path` names on the
   * question's screen, not the one in front now; with none named, the
   * focused one.
   */
  export type FoundHandle = Table<
    typeof findHandleFor,
    [
      /** two boards side by side, the deck focused: the call names the board it means */
      [args: [filePath: "right.board", open: ["left.board", "right.board", "deck.cards"]], expected: { path: "right.board" }],
      [args: [filePath: null, open: ["left.board", "right.board", "deck.cards"]], expected: { path: "deck.cards" }],
      /** closed since the question was asked */
      [args: [filePath: "left.board", open: ["right.board", "deck.cards"]], expected: { why: "left.board is no longer open here." }],
      /** open here, but not on the question's screen */
      [
        args: [filePath: "other.board", open: ["left.board", "right.board", "other.board"]],
        expected: { why: "other.board is not a document on their screen. On their screen: left.board, right.board, deck.cards." },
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
            editor: { kind: "board"; execution_ids: []; model_text: '{"items":[{"id":"shape:a","type":"math"}]}'; description: ""; picture_sha256: "sha-document-view" };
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
