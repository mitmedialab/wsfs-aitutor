/**
 * What `screen-files.ts`'s tests call: which file a tool means, and the
 * files a question sends, over handles made up here. Imported by
 * `screen-files.ts` as a type only.
 */
import type { BoardHandle } from "../editors/whiteboard/registry.svelte";
import type { DocumentHandle } from "../documents/registry.svelte";
import type { ScreenFile } from "../wsfs/";
import { buildFilesOnScreen, buildQuestionScreen, findHandle, resolveFilePath } from "./screen-files";

/** `resolveFilePath` for a whiteboard, `null` for nothing named or nothing focused. */
export const resolveBoardPath = (paths: string[], filePath: string | null, focusedPath: string | null) =>
  resolveFilePath(paths, "whiteboard", filePath ?? undefined, focusedPath ?? undefined);

/** The screen of files written as `[entry, path, kind]`. */
export const buildFromScreen = (files: [entry: string, path: string, kind: string][], focusedPath: string | null) =>
  buildQuestionScreen(
    files.map(([entry, path, kind]): ScreenFile => ({ entry, path, editor: { kind } })),
    focusedPath ?? undefined,
  );

/**
 * A question asked with `left.board` and `right.board` side by side beside
 * `deck.cards`, the deck focused; `open` are the handles open in the tab now.
 * The path of the handle the call reaches, or why none.
 */
export const findHandleFor = (tool: string, filePath: string | null, open: string[]) => {
  const screen = buildQuestionScreen(
    [
      { entry: "e1", path: "left.board", editor: { kind: "board" } },
      { entry: "e2", path: "right.board", editor: { kind: "board" } },
      { entry: "e3", path: "deck.cards", editor: { kind: "cards" } },
    ],
    "deck.cards",
  );
  const match = findHandle(screen, tool, filePath === null ? {} : { file_path: filePath }, open.map((path) => ({ path })));
  return "why" in match ? match : { path: match.handle.path };
};

const board = (entry: string, path: string): BoardHandle => ({
  entry,
  path,
  summary: () => ({ items: [{ id: "shape:a", type: "math" }] }) as never,
  picture: async () => new Blob(["png"]),
  add: async () => [],
  update: () => [],
  remove: () => [],
  editGraph: async () => ({}) as never,
});

const deck = (entry: string, path: string): DocumentHandle => ({
  entry,
  path,
  format: "cards",
  text: () => '{"cards":[]}',
  describe: () => "Deck: Cells",
  picture: async () => undefined,
  edit: () => ({ ok: true, messages: [] }),
});

/**
 * The files sent for main.py (shown twice, side by side), a board, a deck,
 * a board whose editor has not registered yet, and notes.md.
 */
export const buildFiles = () => {
  const boards = new Map([["e2", board("e2", "left.board")]]);
  const documents = new Map([["e3", deck("e3", "deck.cards")]]);
  return buildFilesOnScreen(
    [
      { entry: "e1", path: "main.py" },
      { entry: "e2", path: "left.board" },
      { entry: "e3", path: "deck.cards" },
      { entry: "e4", path: "later.board" },
      { entry: "e1", path: "main.py" },
      { entry: "e5", path: "notes.md" },
    ],
    {
      boardOf: (entry) => boards.get(entry),
      documentOf: (entry) => documents.get(entry),
      isBoardPath: (path) => path.endsWith(".board"),
      visibleRegionOf: (entry) => (entry === "e1" ? "cursor on line 2" : undefined),
      executionIdsOf: (entry) => (entry === "e1" ? ["R-1"] : []),
      storePicture: async (_picture, purpose) => `sha-${purpose}`,
    },
  );
};
