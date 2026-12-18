/**
 * What a person's gestures on a molecule do to its file -- the editor's and
 * the tests' one way of doing them, so what is tested is what is clicked.
 *
 * Every gesture is ONE edit (`doc.edit`), so it is undone as one, and every
 * path in it is found by id in the text as it is at that moment
 * (`placeOf`), never from where the molecule on screen last had it: a stale
 * place is somebody else's atom.
 */
import type { JsonDocument, DocEdit } from "../../json/document";
import type { Json } from "../../json/parse";
import { missingHydrogens } from "./chemistry";
import { current, newAtom, newBond, newId, pairOf, placeOf, type Molecule } from "./format";

type Outcome = { ok: boolean };
const length = (doc: JsonDocument<Molecule>, list: "atoms" | "bonds") => doc.node([list])?.children.length ?? 0;

/** A new atom where the person clicked -- bonded to `bondTo` when it was drawn out of an atom. */
export const placeAtom = (
  doc: JsonDocument<Molecule>,
  element: string,
  x: number,
  y: number,
  options: { bondTo?: string; id?: string; by?: "person" | "tutor" } = {},
): Outcome & { id: string; bondedTo?: string } => {
  const id = options.id ?? newId("a");
  const edits: DocEdit[] = [{ op: "insert", path: ["atoms"], index: length(doc, "atoms"), value: newAtom(element, x, y, id) as Json }];
  const to = options.bondTo !== undefined && placeOf(doc, "atoms", options.bondTo) !== undefined ? options.bondTo : undefined;
  if (to !== undefined) edits.push({ op: "insert", path: ["bonds"], index: length(doc, "bonds"), value: newBond(id, to, 1, `${id}b`) as Json });
  return { ok: doc.edit(edits).ok, id, ...(to !== undefined ? { bondedTo: to } : {}) };
};

/** An atom and every bond to it, at once: bonds from the end of their list first, so the places stay true. */
export const removeAtom = (doc: JsonDocument<Molecule>, id: string): Outcome => {
  const at = placeOf(doc, "atoms", id);
  if (at === undefined) return { ok: false };
  const bonds = current(doc)
    .bonds.filter((bond) => bond.a === id || bond.b === id)
    .map((bond) => placeOf(doc, "bonds", bond.id))
    .filter((place): place is number => place !== undefined)
    .sort((a, b) => b - a);
  return { ok: doc.edit([...bonds.map((place): DocEdit => ({ op: "remove", path: ["bonds", place] })), { op: "remove", path: ["atoms", at] }]).ok };
};

/** An atom dragged: its `x` and `y`, nothing else. */
export const moveAtom = (doc: JsonDocument<Molecule>, id: string, x: number, y: number): Outcome => {
  const at = placeOf(doc, "atoms", id);
  if (at === undefined) return { ok: false };
  return {
    ok: doc.edit([
      { op: "set", path: ["atoms", at, "x"], value: Math.round(x) },
      { op: "set", path: ["atoms", at, "y"], value: Math.round(y) },
    ]).ok,
  };
};

/**
 * A bond drawn from one atom to another -- or, where they are bonded
 * already, that bond one order higher (single, double, triple, single), as a
 * model kit's second stick does.
 */
export const bondAtoms = (doc: JsonDocument<Molecule>, a: string, b: string, id = newId("b")): Outcome & { newBondId?: string } => {
  if (a === b || placeOf(doc, "atoms", a) === undefined || placeOf(doc, "atoms", b) === undefined) return { ok: false };
  const already = current(doc).bonds.find((bond) => pairOf(bond.a, bond.b) === pairOf(a, b));
  if (already) return cycleBond(doc, already.id);
  return { ok: doc.edit([{ op: "insert", path: ["bonds"], index: length(doc, "bonds"), value: newBond(a, b, 1, id) as Json }]).ok, newBondId: id };
};

/** Take a bond away; its atoms stay. */
export const unbond = (doc: JsonDocument<Molecule>, id: string): Outcome => {
  const at = placeOf(doc, "bonds", id);
  return { ok: at !== undefined && doc.edit([{ op: "remove", path: ["bonds", at] }]).ok };
};

/** Single, double, triple, and round again. */
export const cycleBond = (doc: JsonDocument<Molecule>, id: string): Outcome => {
  const at = placeOf(doc, "bonds", id);
  const bond = current(doc).bonds.find((one) => one.id === id);
  if (at === undefined || !bond) return { ok: false };
  return { ok: doc.edit([{ op: "set", path: ["bonds", at, "order"], value: (bond.order % 3) + 1 }]).ok };
};

/** Make an atom another element, keeping its bonds, place and charge. */
export const setElement = (doc: JsonDocument<Molecule>, id: string, element: string): Outcome => {
  const at = placeOf(doc, "atoms", id);
  return { ok: at !== undefined && doc.edit([{ op: "set", path: ["atoms", at, "element"], value: element }]).ok };
};

/** A formal charge one up or down, from -3 to +3. */
export const changeCharge = (doc: JsonDocument<Molecule>, id: string, by: 1 | -1): Outcome => {
  const at = placeOf(doc, "atoms", id);
  const atom = current(doc).atoms.find((one) => one.id === id);
  if (at === undefined || !atom) return { ok: false };
  return { ok: doc.edit([{ op: "set", path: ["atoms", at, "charge"], value: Math.max(-3, Math.min(3, atom.charge + by)) }]).ok };
};

/** Hydrogens on every atom that wants more bonds (`missingHydrogens`): what they were, for whoever is counting. */
export const fillHydrogens = (doc: JsonDocument<Molecule>): Outcome & { atoms: string[]; pairs: string[] } => {
  const more = missingHydrogens(current(doc));
  if (more.atoms.length === 0) return { ok: true, atoms: [], pairs: [] };
  const [atoms, bonds] = [length(doc, "atoms"), length(doc, "bonds")];
  const ok = doc.edit([
    ...more.atoms.map((one, n): DocEdit => ({ op: "insert", path: ["atoms"], index: atoms + n, value: { ...one, by: "" } as Json })),
    ...more.bonds.map((one, n): DocEdit => ({ op: "insert", path: ["bonds"], index: bonds + n, value: { ...one, by: "" } as Json })),
  ]).ok;
  return { ok, atoms: more.atoms.map((one) => one.id), pairs: more.bonds.map((one) => pairOf(one.a, one.b)) };
};
