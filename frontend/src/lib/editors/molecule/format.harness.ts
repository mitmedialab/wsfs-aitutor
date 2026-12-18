/** What `format.ts`'s tests call. Imported by `format.ts` as a type only. */
import * as Y from "yjs";

import { random } from "../../json/parse.harness";
import { JsonDocument, layout, type DocEdit } from "../../json/document";
import { valueOf, type Json } from "../../json/parse";
import { formula, recognize } from "./chemistry";
import { bondAtoms, changeCharge, cycleBond, fillHydrogens, moveAtom, placeAtom, removeAtom, setElement, unbond } from "./actions";
import { MOLECULE, current, describe, newAtom, newBond, pairOf, starter, type Molecule, type WrittenMolecule } from "./format";
import { Tidier, untidyCount } from "./tidy";

export const START = `${layout(starter() as unknown as Json)}\n`;

type Person = { doc: Y.Doc; text: Y.Text; mol: JsonDocument<Molecule>; tidier: Tidier };

const people = (count: number, initial = START): Person[] => {
  const docs: Y.Doc[] = [];
  for (let n = 1; n <= count; n++) {
    const doc = new Y.Doc();
    doc.clientID = n;
    docs.push(doc);
  }
  docs[0].getText("content").insert(0, initial);
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  return docs.map((doc) => {
    // Nothing scheduled: the tests say when each client reads, settles and tidies.
    const mol = new JsonDocument(doc.getText("content"), MOLECULE, { schedule: () => {} });
    return { doc, text: doc.getText("content"), mol, tidier: new Tidier(mol, { after: false }) };
  });
};

const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

const look = (person: Person) => {
  person.mol.flush();
  person.tidier.look();
};

/** Everybody hears everybody and settles; once quiet, the last resorts (repair, tidy) once, as their timers would. */
const settleAll = (all: Person[], lastResorts = true) => {
  let hasRepaired = !lastResorts;
  for (let round = 0; round < 12; round++) {
    for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
    const before = all.map((one) => one.text.toString()).join("\u0000");
    for (const one of all) look(one);
    if (all.map((one) => one.text.toString()).join("\u0000") === before) {
      // Quiet: the repair's timer fires once; the tidier's each time it is quiet, until there is nothing to tidy.
      let hasWritten = false;
      if (!hasRepaired) {
        hasRepaired = true;
        for (const one of all) hasWritten = one.mol.repair() || hasWritten;
      }
      for (const one of all) hasWritten = one.tidier.tidy() || hasWritten;
      if (!hasWritten) return;
    }
  }
  for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
  for (const one of all) look(one);
};

/** Something a person does to a molecule. Atoms and bonds are named by id, as the view keeps them. */
export type Act =
  | { place: string; id: string; x: number; y: number; bondTo?: string; fill?: true }
  | { remove: string }
  | { drag: string; x: number; y: number }
  | { bond: [string, string]; id: string }
  | { unbond: string }
  | { cycle: string }
  | { element: string; to: string }
  | { charge: string; by: 1 | -1 }
  | { name: string; at: number }
  | { notes: string; at: number }
  | { erase: "name" | "notes"; at: number; count: number }
  | { fill: true }
  | { tutor: DocEdit[] }
  | { raw: string; at: string };

/** What happened, for telling a loss from a removal: kept across a whole session. */
export type Ledger = {
  /** Characters typed into the name or notes (each typed once, in a soak). */
  typed: Set<string>;
  /** Characters somebody erased, as they saw them. */
  erased: Set<string>;
  /** Atoms that were ever in the molecule. */
  atoms: Set<string>;
  /** Atoms somebody removed. */
  removed: Set<string>;
  /** Pairs of atoms somebody bonded. */
  pairs: Set<string>;
  /** Pairs somebody unbonded. */
  unbonded: Set<string>;
};

export const ledger = (): Ledger => ({
  typed: new Set(),
  erased: new Set(),
  atoms: new Set(["o1", "h1", "h2"]),
  removed: new Set(),
  pairs: new Set([pairOf("o1", "h1"), pairOf("o1", "h2")]),
  unbonded: new Set(),
});

/** A character made for a soak, each typed once: one of these missing at the end is a loss. */
const isTracked = (char: string) => char.codePointAt(0)! >= 0x4e00;

/** The molecule as the person's view reads it now: from the text when it reads cleanly, as the view's fields are kept. */
const now = (person: Person): Molecule => current(person.mol);

/** Do `act` as the molecule's view would: one edit for what one gesture does, text a keystroke at a time. */
export const perform = (person: Person, act: Act, book?: Ledger): boolean => {
  look(person);
  const { mol, text } = person;
  const view = now(person);
  if ("place" in act) {
    const result = placeAtom(mol, act.place, act.x, act.y, { id: act.id, bondTo: act.bondTo });
    if (result.ok) {
      book?.atoms.add(result.id);
      if (result.bondedTo) book?.pairs.add(pairOf(result.id, result.bondedTo));
    }
    if (result.ok && act.fill) return perform(person, { fill: true }, book);
    return result.ok;
  }
  if ("remove" in act) {
    const ok = removeAtom(mol, act.remove).ok;
    if (ok) book?.removed.add(act.remove);
    return ok;
  }
  if ("drag" in act) return moveAtom(mol, act.drag, act.x, act.y).ok;
  if ("bond" in act) {
    const result = bondAtoms(mol, act.bond[0], act.bond[1], act.id);
    if (result.newBondId) book?.pairs.add(pairOf(act.bond[0], act.bond[1]));
    return result.ok;
  }
  if ("unbond" in act) {
    const bond = view.bonds.find((one) => one.id === act.unbond);
    const ok = bond !== undefined && unbond(mol, act.unbond).ok;
    if (ok) book?.unbonded.add(pairOf(bond!.a, bond!.b));
    return ok;
  }
  if ("cycle" in act) return cycleBond(mol, act.cycle).ok;
  if ("element" in act) return setElement(mol, act.element, act.to).ok;
  if ("charge" in act) return changeCharge(mol, act.charge, act.by).ok;
  if ("name" in act || "notes" in act) {
    const key = "name" in act ? "name" : "notes";
    let at = act.at;
    for (const char of "name" in act ? act.name : act.notes) {
      look(person);
      const was = now(person)[key];
      const where = Math.min(at, was.length);
      if (!mol.type([key], was.slice(0, where) + char + was.slice(where)).ok) return false;
      if (isTracked(char)) book?.typed.add(char);
      at = where + 1;
    }
    return true;
  }
  if ("erase" in act) {
    for (let n = 0; n < act.count; n++) {
      look(person);
      const was = now(person)[act.erase];
      if (was.length === 0) return n > 0;
      const where = Math.min(act.at, was.length - 1);
      if (!mol.type([act.erase], was.slice(0, where) + was.slice(where + 1)).ok) return false;
      book?.erased.add(was[where]);
    }
    return true;
  }
  if ("fill" in act) {
    const result = fillHydrogens(mol);
    for (const one of result.atoms) book?.atoms.add(one);
    for (const one of result.pairs) book?.pairs.add(one);
    return result.ok;
  }
  if ("tutor" in act) {
    const ok = mol.edit(act.tutor, "tutor").ok;
    if (ok)
      for (const edit of act.tutor)
        if (edit.op === "set" && edit.path === "notes" && typeof edit.value === "string") {
          for (const char of edit.value) if (isTracked(char) && !view.notes.includes(char)) book?.typed.add(char);
        } else if (edit.op === "insert" && edit.value !== null && typeof edit.value === "object" && !Array.isArray(edit.value)) {
          const value = edit.value as Record<string, Json>;
          if (String(edit.path).startsWith("atoms")) book?.atoms.add(String(value.id));
          else book?.pairs.add(pairOf(String(value.a), String(value.b)));
        }
    return ok;
  }
  // Typing into the file's text, as Monaco does: after the first occurrence of `at`, a keystroke at a time.
  // Before a number, only one written with a digit 1-9 first: a digit before `-2` or `0` would be a person's own invalid JSON, not a merge's.
  const whole = text.toString();
  let offset = whole.indexOf(act.at);
  while (offset >= 0 && act.at.endsWith(": ") && !/[1-9]/.test(whole[offset + act.at.length] ?? "")) offset = whole.indexOf(act.at, offset + 1);
  if (offset < 0) return false;
  for (let n = 0; n < act.raw.length; n++) text.insert(offset + act.at.length + n, act.raw[n]);
  if (act.at === '"name": "') for (const char of act.raw) if (isTracked(char)) book?.typed.add(char);
  return true;
};

/** Why a text is not a molecule anybody can read as one, or undefined if it is. */
export const valid = (text: string): string | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${(error as Error).message}`;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const object = value as Record<string, unknown>;
  if (typeof object.name !== "string" || typeof object.notes !== "string") return "no name or notes";
  if (!Array.isArray(object.atoms) || !Array.isArray(object.bonds)) return "no atoms or bonds";
  const ids = new Set<string>();
  for (const atom of object.atoms as Record<string, unknown>[]) {
    if (atom === null || typeof atom !== "object") return "an atom is not an object";
    if (typeof atom.id !== "string" || ids.has(atom.id)) return `atom id ${String(atom.id)} missing or twice`;
    ids.add(atom.id);
    if (typeof atom.element !== "string") return `atom ${atom.id}: no element`;
    for (const key of ["x", "y", "charge"]) if (typeof atom[key] !== "number") return `atom ${atom.id}: ${key} is not a number`;
  }
  const bondIds = new Set<string>();
  for (const bond of object.bonds as Record<string, unknown>[]) {
    if (bond === null || typeof bond !== "object") return "a bond is not an object";
    if (typeof bond.id !== "string" || bondIds.has(bond.id)) return `bond id ${String(bond.id)} missing or twice`;
    bondIds.add(bond.id);
    if (typeof bond.a !== "string" || typeof bond.b !== "string") return `bond ${bond.id}: no atoms`;
    if (typeof bond.order !== "number" || ![1, 2, 3].includes(bond.order)) return `bond ${bond.id}: order ${String(bond.order)}`;
  }
  return undefined;
};

const SIGN = ["", "-", "=", "#"];
/** A molecule, briefly. */
const summary = (molecule: Molecule) => ({
  name: molecule.name,
  atoms: molecule.atoms.map((one) => `${one.id}:${one.element}`).join(","),
  bonds: molecule.bonds.map((one) => `${one.id}:${one.a}${SIGN[one.order]}${one.b}`).join(","),
});

/** Each person does one thing before hearing the others; then all hear and settle. */
export const together = (...acts: Act[]) => {
  const all = people(acts.length);
  acts.forEach((act, n) => perform(all[n], act));
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const why = valid(texts[0]);
  return {
    same: new Set(texts).size === 1,
    valid: why ?? true,
    clean: untidyCount(texts[0]) === 0,
    ...summary(all[0].mol.value),
  };
};

/** Five people: one removes the oxygen while four each add an atom bonded to it. */
export const race = () => {
  const all = people(5);
  perform(all[0], { remove: "o1" });
  ["C", "N", "F", "Cl"].forEach((element, n) => perform(all[n + 1], { place: element, id: `p${n}`, x: 100 + 80 * n, y: 320, bondTo: "o1" }));
  settleAll(all);
  const texts = all.map((one) => one.text.toString());
  const value = all[0].mol.value;
  return {
    same: new Set(texts).size === 1,
    valid: valid(texts[0]) ?? true,
    clean: untidyCount(texts[0]) === 0,
    atoms: value.atoms.length,
    oxygen: value.atoms.some((one) => one.id === "o1"),
    bondsToNothing: untidyCount(texts[0]),
  };
};

/** Two fill in hydrogens on a bare carbon at once. */
export const fillTogether = () => {
  const bare = `${layout({ name: "", notes: "", atoms: [newAtom("C", 300, 200, "c")], bonds: [] } as unknown as Json)}\n`;
  const all = people(2, bare);
  perform(all[0], { fill: true });
  perform(all[1], { fill: true });
  settleAll(all);
  const value = all[0].mol.value;
  return { same: all[0].text.toString() === all[1].text.toString(), formula: formula(value), name: recognize(value) };
};

/** The tutor's change taken back on its own. */
export const tutorUndo = () => {
  const [one] = people(1);
  perform(one, { name: "!", at: 5 });
  perform(one, { tutor: [{ op: "insert", path: "atoms", value: { id: "t1", element: "C", x: 500, y: 100, charge: 0, by: "tutor" } }] });
  look(one);
  const before = summary(one.mol.value).atoms;
  one.mol.undoTutor();
  look(one);
  return { before, after: summary(one.mol.value).atoms, name: one.mol.value.name };
};

/** An empty file begins as water. */
export const beginEmpty = () => {
  const [one] = people(1, "");
  const hasBegun = one.mol.begin();
  look(one);
  return { hasBegun, valid: valid(one.text.toString()) ?? true, formula: formula(one.mol.value), name: recognize(one.mol.value) };
};

/** A methane one hydrogen short, as the tutor reads it. */
export const describeSample = () => {
  const molecule: WrittenMolecule = {
    name: "Methane, nearly",
    notes: "one hydrogen short",
    atoms: [newAtom("C", 300, 200, "c"), newAtom("H", 300, 150, "h1"), newAtom("H", 250, 200, "h2"), newAtom("H", 350, 200, "h3")],
    bonds: [newBond("c", "h1", 1, "b1"), newBond("c", "h2", 1, "b2"), newBond("c", "h3", 1, "b3")],
  };
  return describe(MOLECULE.read(molecule as unknown as Json));
};

/** The things people do, for every pair of them at once. */
const ACTS: Act[] = [
  { name: "Big ", at: 0 },
  { name: "!", at: 5 },
  { notes: "x", at: 0 },
  { erase: "name", at: 1, count: 2 },
  { place: "C", id: "c9", x: 450, y: 260 },
  { place: "N", id: "n9", x: 200, y: 100, bondTo: "h2" },
  { place: "C", id: "c8", x: 600, y: 100, fill: true },
  { remove: "h2" },
  { remove: "o1" },
  { drag: "h1", x: 100, y: 100 },
  { drag: "o1", x: 500, y: 300 },
  { bond: ["h1", "h2"], id: "x1" },
  { bond: ["h2", "h1"], id: "x2" },
  { unbond: "b1" },
  { cycle: "b1" },
  { cycle: "b2" },
  { element: "h1", to: "Cl" },
  { charge: "o1", by: 1 },
  { tutor: [{ op: "set", path: "atoms[1].x", value: 250 }] },
  { tutor: [{ op: "insert", path: "atoms", value: { id: "t1", element: "C", x: 600, y: 300, charge: 0, by: "tutor" } }] },
  { raw: "7", at: '"x": ' },
  { raw: "Q", at: '"name": "' },
];

export const everyPair = () => {
  const bad: string[] = [];
  let tried = 0;
  for (const a of ACTS)
    for (const b of ACTS) {
      tried++;
      const result = together(a, b);
      if (!result.same || result.valid !== true || !result.clean)
        bad.push(`${JSON.stringify(a)} + ${JSON.stringify(b)}: ${!result.same ? "diverged" : result.valid !== true ? result.valid : "untidy"}`);
    }
  return { tried, bad };
};

/** A random act on whatever the molecule says now. Typed characters are each new (`fresh`), so a lost one can be told from an erased one. */
const randomAct = (person: Person, next: () => number, nextId: () => string, fresh: () => string): Act => {
  look(person);
  const view = now(person);
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)];
  const randomText = () => (next() < 0.15 ? pick(['"', "\n", "é"]) + fresh() : fresh() + (next() < 0.3 ? fresh() : ""));
  const roll = next();
  if (view.atoms.length === 0 || roll < 0.15) {
    const bondTo = view.atoms.length > 0 && next() < 0.6 ? pick(view.atoms).id : undefined;
    return { place: pick(["C", "H", "O", "N"]), id: nextId(), x: Math.round(next() * 700), y: Math.round(next() * 400), ...(bondTo ? { bondTo } : {}) };
  }
  const atom = pick(view.atoms);
  if (roll < 0.22) return { remove: atom.id };
  if (roll < 0.32) return { drag: atom.id, x: Math.round(next() * 700), y: Math.round(next() * 400) };
  if (roll < 0.44) return { bond: [atom.id, pick(view.atoms).id], id: nextId() };
  if (roll < 0.49 && view.bonds.length) return { unbond: pick(view.bonds).id };
  if (roll < 0.56 && view.bonds.length) return { cycle: pick(view.bonds).id };
  if (roll < 0.61) return { element: atom.id, to: pick(["C", "H", "O", "N", "Cl", "S"]) };
  if (roll < 0.65) return { charge: atom.id, by: next() < 0.5 ? 1 : -1 };
  if (roll < 0.72) return { name: randomText(), at: Math.floor(next() * (view.name.length + 1)) };
  if (roll < 0.78) return { notes: randomText(), at: Math.floor(next() * (view.notes.length + 1)) };
  if (roll < 0.82) {
    const key = next() < 0.5 ? "name" : "notes";
    return { erase: key, at: Math.floor(next() * Math.max(1, view[key].length)), count: 1 + Math.floor(next() * 2) };
  }
  if (roll < 0.87) {
    const kind = next();
    if (kind < 0.4) return { tutor: [{ op: "insert", path: "atoms", value: { id: nextId(), element: "O", x: Math.round(next() * 700), y: 40, charge: 0, by: "tutor" } }] };
    if (kind < 0.7) return { tutor: [{ op: "set", path: `atoms[${atom.at}].x`, value: Math.round(next() * 700) }] };
    return { tutor: [{ op: "set", path: "notes", value: `${view.notes} ${fresh()}` }] };
  }
  if (roll < 0.93) return next() < 0.5 ? { raw: fresh(), at: '"name": "' } : { raw: String(1 + Math.floor(next() * 9)), at: '"y": ' };
  return { fill: true };
};

/** What `book` says was done and is not in `text` without anybody having undone it. */
const findLosses = (text: string, book: Ledger) => {
  const final = JSON.parse(text) as { name: string; notes: string; atoms: { id: string }[]; bonds: { a: string; b: string }[] };
  const keptText = final.name + final.notes;
  const lostChars = [...book.typed].filter((one) => !keptText.includes(one) && !book.erased.has(one));
  const present = new Set(final.atoms.map((one) => one.id));
  const lostAtoms = [...book.atoms].filter((one) => !present.has(one) && !book.removed.has(one));
  const bondedPairs = new Set(final.bonds.map((one) => pairOf(one.a, one.b)));
  const lostPairs = [...book.pairs].filter((pair) => {
    if (bondedPairs.has(pair) || book.unbonded.has(pair)) return false;
    return !pair.split("\u0000").some((id) => book.removed.has(id));
  });
  return { lostChars, lostAtoms, lostPairs };
};

/**
 * For finding out where a soak session loses something: the first round
 * after which everybody, hearing everything and settling (`lastResorts`:
 * with the repair), has lost something -- with that round's acts, and the
 * texts before it and after settling.
 */
export const firstLoss = (
  seed: number,
  rounds: number,
  hear: number,
  crowd: number,
  lastResorts = true,
  watch?: (round: number, from: number, to: number, mergedText: string, settledText: string, update: Uint8Array) => void,
) => {
  const next = random(seed * 7919);
  let nextId = 0;
  let char = 0;
  const book = ledger();
  const all = people(crowd);
  for (let round = 0; round < rounds; round++) {
    const before = all.map((one) => one.text.toString());
    const states = all.map((one) => Y.encodeStateAsUpdate(one.doc));
    const acts: string[] = [];
    for (const [n, person] of all.entries()) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next, () => `s${seed}x${nextId++}`, () => String.fromCodePoint(0x4e00 + char++));
      acts.push(`${n + 1}: ${JSON.stringify(act)} -> ${perform(person, act, book)}`);
    }
    for (const from of all)
      for (const to of all) {
        if (from === to || next() >= hear) continue;
        const prior = Y.encodeStateAsUpdate(to.doc);
        exchange(from.doc, to.doc);
        const mergedText = to.text.toString();
        look(to);
        watch?.(round, from.doc.clientID, to.doc.clientID, mergedText, to.text.toString(), Y.mergeUpdates([prior, Y.encodeStateAsUpdate(from.doc)]));
      }
    let tidyNote = "";
    if (next() < 0.15) {
      const n = Math.floor(next() * all.length);
      tidyNote = `${n + 1} tidied: ${all[n].tidier.tidy()}`;
    }
    const clones = all.map((one) => {
      const doc = new Y.Doc();
      doc.clientID = one.doc.clientID;
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(one.doc));
      const mol = new JsonDocument(doc.getText("content"), MOLECULE, { schedule: () => {} });
      const tidier = new Tidier(mol, { after: false });
      for (const id of one.tidier.knownIds) tidier.knownIds.add(id);
      return { doc, text: doc.getText("content"), mol, tidier };
    });
    settleAll(clones, lastResorts);
    const ending = clones[0].text.toString();
    if (valid(ending) !== undefined) continue;
    const losses = findLosses(ending, book);
    if (losses.lostChars.length || losses.lostAtoms.length || losses.lostPairs.length)
      return { round, acts, tidyNote, losses, before, states, afterStates: all.map((one) => Y.encodeStateAsUpdate(one.doc)), after: all.map((one) => one.text.toString()), ending };
  }
  return undefined;
};

export type SoakResult = {
  /** Every session's final text, when asked for. */
  endings?: string[];
  bad: string[];
  /** Over the sessions that ended valid: bonds to nothing or second bonds left in the file. */
  untidy: number;
  typed: number;
  lostTyping: number;
  atoms: number;
  lostAtoms: number;
  pairs: number;
  lostBonds: number;
  /** Which sessions lost what, for looking at. */
  losses: string[];
};

/**
 * THE PROPERTY: `crowd` people working on one molecule for `rounds` rounds,
 * hearing each other at the rate `hear`, every client settling, and now and
 * then one tidying while the others go on (its timer firing). At the end
 * everybody holds the same text; it is a molecule; no bond in it points at
 * nothing or doubles another; and NOTHING ANYBODY DID IS GONE unless
 * somebody undid it -- every character typed into the name or notes is
 * there unless erased, every atom unless removed, every bonded pair unless
 * unbonded or one of its atoms removed.
 */
export const soak = (seeds: number, rounds: number, hear: number, crowd: number, first = 1, keep = false): SoakResult => {
  const out: SoakResult = { ...(keep ? { endings: [] } : {}), bad: [], untidy: 0, typed: 0, lostTyping: 0, atoms: 0, lostAtoms: 0, pairs: 0, lostBonds: 0, losses: [] };
  for (let seed = first; seed < first + seeds; seed++) {
    const next = random(seed * 7919);
    let nextId = 0;
    let char = 0;
    const book = ledger();
    const all = people(crowd);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        perform(person, randomAct(person, next, () => `s${seed}x${nextId++}`, () => String.fromCodePoint(0x4e00 + char++)), book);
      }
      for (const from of all)
        for (const to of all) {
          if (from === to || next() >= hear) continue;
          exchange(from.doc, to.doc);
          look(to);
        }
      // One client's quiet timer firing while the rest go on.
      if (next() < 0.15) all[Math.floor(next() * all.length)].tidier.tidy();
    }
    settleAll(all);
    const texts = all.map((one) => one.text.toString());
    out.endings?.push(texts[0]);
    if (new Set(texts).size !== 1) {
      out.bad.push(`seed ${seed}: diverged`);
      continue;
    }
    const why = valid(texts[0]);
    if (why !== undefined) {
      out.bad.push(`seed ${seed}: ${why}`);
      continue;
    }
    out.untidy += untidyCount(texts[0]);
    const { lostChars, lostAtoms, lostPairs } = findLosses(texts[0], book);
    out.typed += book.typed.size;
    out.lostTyping += lostChars.length;
    out.atoms += book.atoms.size;
    out.lostAtoms += lostAtoms.length;
    out.pairs += book.pairs.size;
    out.lostBonds += lostPairs.length;
    if (lostChars.length || lostAtoms.length || lostPairs.length)
      out.losses.push(`seed ${seed}: typing ${lostChars.join("")} atoms ${lostAtoms.join(",")} pairs ${lostPairs.map((one) => one.replace("\u0000", "-")).join(",")}`);
  }
  return out;
};

/** One session of a soak, for looking at. */
export const soakOne = (seed: number, rounds: number, hear: number, crowd: number) => soak(1, rounds, hear, crowd, seed);

/** One session's final text, for looking at. */
export const soakEnding = (seed: number, rounds: number, hear: number, crowd: number) => soak(1, rounds, hear, crowd, seed, true).endings![0];

/** How a soak ends, for the tests. */
export const holdsUp = (seeds: number, rounds: number, hear: number, most: number, crowd: number) => {
  const result = soak(seeds, rounds, hear, crowd);
  return {
    diverged: result.bad.filter((one) => one.endsWith("diverged")).length,
    fewInvalid: result.bad.length <= most,
    untidy: result.untidy,
    lostTyping: result.lostTyping,
    lostAtoms: result.lostAtoms,
    lostBonds: result.lostBonds,
  };
};
