/**
 * Which editor a file opens in, decided by its name: one table, `VIEWS`.
 *
 * A board, a notebook, a deck, a beat, a circuit, a molecule, a reading and a
 * matrix each have an editor of their own over the file's JSON text; every other
 * file opens as text in Monaco. Decided by NAME, because a new file is empty and an empty
 * file's content says nothing (see `FileView.svelte`).
 *
 * A new format is a row here. Give it an `editor` loader whose component takes
 * `EditorProps` and `FileView` mounts it beside the file's text, the way it
 * mounts a deck; the board and the notebook take more than that and are
 * mounted by name.
 *
 * EVERY EDITOR IS LOADED WHEN A FILE OF ITS KIND FIRST OPENS, never with the
 * page: this module imports none of them, so a person who never opens a
 * circuit never downloads one. The matchers are names, not imports, for the
 * same reason.
 *
 * A DEPLOYMENT CHOOSES WHICH EDITORS IT OFFERS (`EDITORS` on the server, told
 * to the page when a workspace opens: `allowEditors`). A file whose editor is
 * not offered opens as text, like any other file: its JSON is still the file,
 * kept and versioned, and the tutor reads it as text.
 */
import type { Component } from "svelte";
import type * as Y from "yjs";

/** The editors a file can open in other than Monaco, one per format in {@link VIEWS}. */
export type ViewName = "board" | "notebook" | "deck" | "beat" | "circuit" | "molecule" | "reading" | "matrix";

/** Every name an `EDITORS` list may hold: the views, and `json`, the tree beside a `.tree.json` file's text. */
export type EditorName = ViewName | "json";

/** What an editor of a document's JSON text is given by `FileView`. */
export type EditorProps = {
  /** The open file's id, which the editor registers its handle under. */
  entry: string;
  /** The file's path in the workspace, which the tutor is told and finds it by. */
  path: string;
  /** The file's text, in its room. */
  text: Y.Text;
  /** Show the document without letting it change: edits through it, the person's or the tutor's, are refused. */
  readonly?: boolean;
  /**
   * This is an old version of the file, shown beside it (`VersionContent.svelte`):
   * the tutor is not told of it. It finds a document by its path, and would
   * otherwise read, and take for the file, what the file no longer says.
   */
  preview?: boolean;
  /** Called after each change the person makes, so the file is saved. */
  onWrite?: () => void;
  /** Show the file's text beside the editor, at this offset. */
  reveal?: (offset: number) => void;
};

/** One row of {@link VIEWS}: a format, how its files are recognized, and its editor. */
export type DocumentView = {
  /** Also the noun in the editor's toolbar: "Show this deck's text". */
  name: ViewName;
  /** Whether a file of this path opens here. The first row that matches wins. */
  matches: (path: string) => boolean;
  /** The editor, when the file's text is all it needs: loaded the first time one opens. */
  editor?: () => Promise<Component<EditorProps>>;
};

/** Whether a path ends in `extension`, whatever its case: how every format here is recognized. */
const endsIn = (extension: string) => (path: string) => path.toLowerCase().endsWith(extension);

/** The component a module exports as its default, for an `editor` loader. */
const component = <P extends Record<string, unknown>>(module: Promise<{ default: Component<P> }>) =>
  module.then((loaded) => loaded.default as unknown as Component<EditorProps>);

/**
 * Every format with an editor of its own, in the order they are tried.
 * A row without an `editor` (the board, the notebook) is mounted by name in
 * `FileView.svelte`, because its editor needs more than {@link EditorProps}.
 */
export const VIEWS: readonly DocumentView[] = [
  { name: "board", matches: endsIn(".board") },
  { name: "notebook", matches: endsIn(".ipynb") },
  { name: "deck", matches: endsIn(".cards"), editor: () => component(import("../editors/cards/CardsView.svelte")) },
  { name: "beat", matches: endsIn(".beat"), editor: () => component(import("../editors/beat/BeatView.svelte")) },
  { name: "circuit", matches: endsIn(".circuit"), editor: () => component(import("../editors/circuit/CircuitView.svelte")) },
  { name: "molecule", matches: endsIn(".molecule"), editor: () => component(import("../editors/molecule/MoleculeView.svelte")) },
  { name: "reading", matches: endsIn(".reading"), editor: () => component(import("../editors/reading/ReadingView.svelte")) },
  { name: "matrix", matches: endsIn(".matrix"), editor: () => component(import("../editors/matrix/MatrixView.svelte")) },
];

/** Every name an `EDITORS` list may hold, in the table's order. */
export const EDITOR_NAMES: readonly EditorName[] = [...VIEWS.map((view) => view.name), "json"];

/** The editors this deployment offers; `undefined` for every one. */
let allowed: ReadonlySet<EditorName> | undefined;

/**
 * Offer only `names` (unknown names are ignored), or every editor with
 * `undefined` or `null`: what the server said when the workspace opened
 * (`editors` in its answer). Set before any file opens, as `OpenWorkspace`
 * does; a file already open keeps the editor it opened in.
 */
export const allowEditors = (names: readonly string[] | null | undefined) => {
  allowed = names == null ? undefined : new Set(EDITOR_NAMES.filter((name) => names.includes(name)));
};

/** Whether this deployment offers the editor `name`. */
export const isAllowed = (name: EditorName): boolean => allowed === undefined || allowed.has(name);

/** The row this file opens in, or `undefined` for text: the first that matches, if it is offered. */
export const viewFor = (path: string): DocumentView | undefined => {
  const view = VIEWS.find((one) => one.matches(path));
  return view && isAllowed(view.name) ? view : undefined;
};

/** The editor of its own this file opens in, or `undefined` for text. */
export const chooseView = (path: string): ViewName | undefined => viewFor(path)?.name;

import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { viewAllowing, viewOf } from "./views.harness";

declare namespace chooseView {
  /**
   * PINNED: what each name opened in before the editors were one table, so
   * that the table is known to choose exactly as the chain of checks did.
   * `tree` is whether the text gets the JSON tree beside it (`dialectOf`).
   */
  export type PinnedChoices = Table<
    typeof viewOf,
    [
      [args: [path: "deck.cards"], expected: { view: "deck"; tree: null }],
      [args: [path: "DECK.CARDS"], expected: { view: "deck"; tree: null }],
      [args: [path: "Deck.Cards"], expected: { view: "deck"; tree: null }],
      [args: [path: "song.beat"], expected: { view: "beat"; tree: null }],
      [args: [path: "SONG.BEAT"], expected: { view: "beat"; tree: null }],
      [args: [path: "Song.Beat"], expected: { view: "beat"; tree: null }],
      [args: [path: "lab.circuit"], expected: { view: "circuit"; tree: null }],
      [args: [path: "LAB.CIRCUIT"], expected: { view: "circuit"; tree: null }],
      [args: [path: "Lab.Circuit"], expected: { view: "circuit"; tree: null }],
      [args: [path: "water.molecule"], expected: { view: "molecule"; tree: null }],
      [args: [path: "WATER.MOLECULE"], expected: { view: "molecule"; tree: null }],
      [args: [path: "Water.Molecule"], expected: { view: "molecule"; tree: null }],
      [args: [path: "unit-1.reading"], expected: { view: "reading"; tree: null }],
      [args: [path: "UNIT-1.READING"], expected: { view: "reading"; tree: null }],
      [args: [path: "shear.matrix"], expected: { view: "matrix"; tree: null }],
      [args: [path: "SHEAR.MATRIX"], expected: { view: "matrix"; tree: null }],
      [args: [path: "analysis.ipynb"], expected: { view: "notebook"; tree: null }],
      [args: [path: "ANALYSIS.IPYNB"], expected: { view: "notebook"; tree: null }],
      [args: [path: "Analysis.Ipynb"], expected: { view: "notebook"; tree: null }],
      [args: [path: "drawing.board"], expected: { view: "board"; tree: null }],
      [args: [path: "DRAWING.BOARD"], expected: { view: "board"; tree: null }],
      [args: [path: "Drawing.Board"], expected: { view: "board"; tree: null }],
      [args: [path: "plan.tree.json"], expected: { view: "text"; tree: "json" }],
      [args: [path: "PLAN.TREE.JSON"], expected: { view: "text"; tree: "json" }],
      [args: [path: "Plan.Tree.Json"], expected: { view: "text"; tree: "json" }],
      [args: [path: "plan.tree.jsonc"], expected: { view: "text"; tree: "jsonc" }],
      [args: [path: "PLAN.TREE.JSONC"], expected: { view: "text"; tree: "jsonc" }],
      [args: [path: "Plan.Tree.Jsonc"], expected: { view: "text"; tree: "jsonc" }],
      [args: [path: "data.json"], expected: { view: "text"; tree: null }],
      [args: [path: "DATA.JSON"], expected: { view: "text"; tree: null }],
      [args: [path: "settings.jsonc"], expected: { view: "text"; tree: null }],
      [args: [path: "PLAN.TREE.JSONC"], expected: { view: "text"; tree: "jsonc" }],
      [args: [path: "plan.tree.json.bak"], expected: { view: "text"; tree: null }],
      [args: [path: "notes.board.txt"], expected: { view: "text"; tree: null }],
      [args: [path: "notes.board.json"], expected: { view: "text"; tree: null }],
      [args: [path: "deck.cards.bak"], expected: { view: "text"; tree: null }],
      [args: [path: "analysis.ipynb.json"], expected: { view: "text"; tree: null }],
      [args: [path: "my.molecule"], expected: { view: "molecule"; tree: null }],
      [args: [path: "molecule.txt"], expected: { view: "text"; tree: null }],
      [args: [path: ".board"], expected: { view: "board"; tree: null }],
      [args: [path: ".cards"], expected: { view: "deck"; tree: null }],
      [args: [path: ".ipynb"], expected: { view: "notebook"; tree: null }],
      [args: [path: ".tree.json"], expected: { view: "text"; tree: "json" }],
      [args: [path: ".gitignore"], expected: { view: "text"; tree: null }],
      [args: [path: ".hidden"], expected: { view: "text"; tree: null }],
      [args: [path: "Makefile"], expected: { view: "text"; tree: null }],
      [args: [path: "README"], expected: { view: "text"; tree: null }],
      [args: [path: "LICENSE"], expected: { view: "text"; tree: null }],
      [args: [path: "board"], expected: { view: "text"; tree: null }],
      [args: [path: "circuit"], expected: { view: "text"; tree: null }],
      [args: [path: "main.py"], expected: { view: "text"; tree: null }],
      [args: [path: "main.cpp"], expected: { view: "text"; tree: null }],
      [args: [path: "hello.c"], expected: { view: "text"; tree: null }],
      [args: [path: "notes.txt"], expected: { view: "text"; tree: null }],
      [args: [path: "README.md"], expected: { view: "text"; tree: null }],
      [args: [path: "picture.png"], expected: { view: "text"; tree: null }],
      [args: [path: "week-1/drawing.board"], expected: { view: "board"; tree: null }],
      [args: [path: "notes/Deck.CARDS"], expected: { view: "deck"; tree: null }],
      [args: [path: "a.cards/main.py"], expected: { view: "text"; tree: null }],
      [args: [path: "lab.board/readme.md"], expected: { view: "text"; tree: null }],
      [args: [path: "deep/nested/path/song.beat"], expected: { view: "beat"; tree: null }],
      [args: [path: "deep/nested/path/plan.TREE.json"], expected: { view: "text"; tree: "json" }],
      [args: [path: "folder.ipynb/"], expected: { view: "text"; tree: null }],
      [args: [path: "spaces in name.board"], expected: { view: "board"; tree: null }],
      [args: [path: "trailing.board "], expected: { view: "text"; tree: null }],
    ]
  >;
}

declare namespace allowEditors {
  /**
   * An intro-programming deployment (`EDITORS=notebook`): notebooks open as
   * notebooks, and every other structured file as plain text, a `.tree.json`
   * without its tree.
   */
  export type OnlyNotebooks = Table<
    typeof viewAllowing,
    [
      [args: [names: ["notebook"], path: "analysis.ipynb"], expected: { view: "notebook"; tree: null }],
      [args: [names: ["notebook"], path: "drawing.board"], expected: { view: "text"; tree: null }],
      [args: [names: ["notebook"], path: "deck.cards"], expected: { view: "text"; tree: null }],
      [args: [names: ["notebook"], path: "lab.circuit"], expected: { view: "text"; tree: null }],
      [args: [names: ["notebook"], path: "plan.tree.json"], expected: { view: "text"; tree: null }],
      [args: [names: ["notebook"], path: "main.py"], expected: { view: "text"; tree: null }],
    ]
  >;
  /** None at all (`EDITORS=` with nothing in it): everything is text. */
  export type None = Table<
    typeof viewAllowing,
    [
      [args: [names: [], path: "analysis.ipynb"], expected: { view: "text"; tree: null }],
      [args: [names: [], path: "Week-1/Drawing.BOARD"], expected: { view: "text"; tree: null }],
    ]
  >;
  /** Every one (no `EDITORS`, as before there was a list): what the pinned table above says. */
  export type Every = Table<
    typeof viewAllowing,
    [
      [args: [names: null, path: "drawing.board"], expected: { view: "board"; tree: null }],
      [args: [names: null, path: "plan.tree.json"], expected: { view: "text"; tree: "json" }],
      [args: [names: ["json", "deck"], path: "plan.tree.jsonc"], expected: { view: "text"; tree: "jsonc" }],
      [args: [names: ["json", "deck", "nonsense"], path: "deck.cards"], expected: { view: "deck"; tree: null }],
    ]
  >;
}
