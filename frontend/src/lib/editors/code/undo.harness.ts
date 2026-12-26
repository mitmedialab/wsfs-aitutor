/**
 * What `undo.ts`'s tests call: two people's copies of one shared text, one of
 * them typing through an editor whose Ctrl+Z is a `SharedUndo`. The editor
 * is stood in for by what its binding does to the text -- a transaction
 * whose origin is the binding -- so nothing here needs monaco. Imported by
 * `undo.ts` as a type only.
 */
import * as Y from "yjs";

import { JsonDocument, layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { removeAtom } from "../molecule/actions";
import { MOLECULE, newAtom, newBond, type Molecule } from "../molecule/format";
import { Tidier } from "../molecule/tidy";
import { SharedUndo } from "./undo";

const copies = (initial: string) => {
  const docs = [1, 2].map((client) => {
    const doc = new Y.Doc();
    doc.clientID = client;
    return doc;
  });
  docs[0].getText("content").insert(0, initial);
  Y.applyUpdate(docs[1], Y.encodeStateAsUpdate(docs[0]));
  return docs;
};

/** Both copies hear each other. */
const exchange = (docs: Y.Doc[]) => {
  for (const from of docs) for (const to of docs) if (from !== to) Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
};

/** An editor's binding, as its transactions carry it: the origin `SharedUndo` tracks. */
const binding = (text: Y.Text) => ({ ytext: text, monacoModel: {} });

/** A keystroke in the editor: what the binding makes of one, a delete and an insert in one transaction. */
const typeKeystroke = (text: Y.Text, by: unknown, at: number, removedCount: number, insertedText: string) =>
  text.doc!.transact(() => {
    text.delete(at, removedCount);
    text.insert(at, insertedText);
  }, by);

/**
 * One person types at the end of a line, somebody else then types at the top,
 * and the first presses Ctrl+Z: what both copies say, and where the step was.
 */
export const undoAfterSomebodyTypesAbove = () => {
  const [mine, theirs] = copies("line one\nline two\nline three\n");
  const text = mine.getText("content");
  const editor = binding(text);
  const history = new SharedUndo(text, editor);
  typeKeystroke(text, editor, "line one\nline two\nline three".length, 0, " XYZ");
  exchange([mine, theirs]);
  theirs.getText("content").insert(0, "AAAA ");
  exchange([mine, theirs]);
  const at = history.undo();
  exchange([mine, theirs]);
  return { mine: text.toString(), theirs: theirs.getText("content").toString(), at };
};

type Observation = { oxygen: string | undefined; race1: boolean; same: boolean };

/**
 * `molecule.mjs` sections 4 and 5, without a browser. One tab removes an atom
 * while the other's tutor bonds to it; in the second tab, a person types S
 * over the oxygen in the text; that tab's tidier takes the dangling bond out;
 * the person presses Ctrl+Z, then redoes, then undoes again. Whether the bond
 * was dangling, and after each step: the oxygen's element, whether the bond
 * is back, and whether both copies agree.
 */
export const tidyThenUndo = () => {
  const initial = `${layout({
    name: "Water",
    notes: "",
    atoms: [newAtom("O", 360, 200, "o1"), newAtom("H", 314, 232, "h1"), newAtom("H", 406, 232, "h2"), newAtom("N", 140, 360, "n1"), newAtom("Cl", 240, 360, "cl")],
    bonds: [newBond("o1", "h1", 1, "b1"), newBond("o1", "h2", 1, "b2")],
  } as unknown as Json)}\n`;
  const docs = copies(initial);
  const [a, b] = docs.map((doc) => {
    const mol = new JsonDocument<Molecule>(doc.getText("content"), MOLECULE, { schedule: () => {} });
    return { doc, text: doc.getText("content"), mol, tidier: new Tidier(mol, { after: false }) };
  });

  removeAtom(a.mol, "n1");
  b.mol.edit([{ op: "insert", path: "bonds", value: { id: "race1", a: "cl", b: "n1", order: 1, by: "tutor" } }], "tutor");
  exchange(docs);

  const editor = binding(b.text);
  const history = new SharedUndo(b.text, editor);
  const oxygen = b.text.toString().indexOf('"element": "O"') + '"element": "'.length;
  typeKeystroke(b.text, editor, oxygen, 1, "S");
  const hasDanglingBond = b.text.toString().includes('"race1"');
  b.mol.flush();
  b.tidier.tidy();
  exchange(docs);

  const observe = (): Observation => {
    exchange(docs);
    b.mol.flush();
    const value = b.mol.value;
    return {
      oxygen: value.atoms.find((atom) => atom.id === "o1")?.element,
      race1: b.text.toString().includes('"race1"'),
      same: a.text.toString() === b.text.toString(),
    };
  };
  const before = observe();
  history.undo();
  const afterUndo = observe();
  history.redo();
  const afterRedo = observe();
  history.undo();
  return { hasDanglingBond, before, afterUndo, afterRedo, afterSecondUndo: observe() };
};

/**
 * A person types a bond into the text, to an atom somebody else then removes,
 * and their tidier takes the bond out. Their Ctrl+Z: what it changed, and
 * whether the bond came back.
 */
export const tidyOwnBondThenUndo = () => {
  const initial = `${layout({
    name: "",
    notes: "",
    atoms: [newAtom("C", 300, 200, "c"), newAtom("N", 360, 200, "n")],
    bonds: [],
  } as unknown as Json)}\n`;
  const docs = copies(initial);
  const [a, b] = docs.map((doc) => {
    const mol = new JsonDocument<Molecule>(doc.getText("content"), MOLECULE, { schedule: () => {} });
    return { doc, text: doc.getText("content"), mol, tidier: new Tidier(mol, { after: false }) };
  });
  const editor = binding(b.text);
  const history = new SharedUndo(b.text, editor);
  const list = b.text.toString().indexOf('"bonds": [') + '"bonds": ['.length;
  typeKeystroke(b.text, editor, list, 0, '{"id": "mine", "a": "c", "b": "n", "order": 1, "by": ""}');
  removeAtom(a.mol, "n");
  exchange(docs);
  b.mol.flush();
  const hasTidied = b.tidier.tidy();
  const undoResult = history.undo();
  exchange(docs);
  return { hasTidied, undoResult: undoResult ?? "nothing", bondBack: b.text.toString().includes('"mine"') };
};
