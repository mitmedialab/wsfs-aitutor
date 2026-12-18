/**
 * Which editor a file opens in, decided by its name: one table, `VIEWS`.
 *
 * A board, a notebook, a deck, a beat, a circuit and a molecule each have an
 * editor of their own over the file's JSON text; every other file opens as
 * text in Monaco. Decided by NAME, because a new file is empty and an empty
 * file's content says nothing (see `FileView.svelte`).
 *
 * A new format is a row here. Give it an `editor` taking `EditorProps` and
 * `FileView` mounts it beside the file's text, the way it mounts a deck; the
 * board and the notebook take more than that and are mounted by name.
 */
import type { Component } from "svelte";
import type * as Y from "yjs";
import { isBoard } from "../editors/whiteboard";
import { isNotebook } from "../editors/notebook";
import { CardsView, isDeck } from "../editors/cards";
import { BeatView, isBeat } from "../editors/beat";
import { CircuitView, isCircuit } from "../editors/circuit";
import { MoleculeView, isMolecule } from "../editors/molecule";
import { ReadingView, isReading } from "../editors/reading";

/** The editors a file can open in other than Monaco, one per format in {@link VIEWS}. */
export type ViewName = "board" | "notebook" | "deck" | "beat" | "circuit" | "molecule" | "reading";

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
  /** Called after each change the person makes, so the file is saved. */
  reportWrite?: () => void;
  /** Show the file's text beside the editor, at this offset. */
  reveal?: (offset: number) => void;
};

/** One row of {@link VIEWS}: a format, how its files are recognized, and its editor. */
export type DocumentView = {
  /** Also the noun in the editor's toolbar: "Show this deck's text". */
  name: ViewName;
  /** Whether a file of this path opens here. The first row that matches wins. */
  matches: (path: string) => boolean;
  /** The editor, when the file's text is all it needs. */
  editor?: Component<EditorProps>;
};

/**
 * Every format with an editor of its own, in the order they are tried.
 * A row without an `editor` (the board, the notebook) is mounted by name in
 * `FileView.svelte`, because its editor needs more than {@link EditorProps}.
 */
export const VIEWS: readonly DocumentView[] = [
  { name: "board", matches: isBoard },
  { name: "notebook", matches: isNotebook },
  { name: "deck", matches: isDeck, editor: CardsView },
  { name: "beat", matches: isBeat, editor: BeatView },
  { name: "circuit", matches: isCircuit, editor: CircuitView },
  { name: "molecule", matches: isMolecule, editor: MoleculeView },
  { name: "reading", matches: isReading, editor: ReadingView },
];

/** The row this file opens in, or `undefined` for text. */
export const viewFor = (path: string): DocumentView | undefined =>
  VIEWS.find((view) => view.matches(path));

/** The editor of its own this file opens in, or `undefined` for text. */
export const chooseView = (path: string): ViewName | undefined => viewFor(path)?.name;

import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { viewOf } from "./views.harness";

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
