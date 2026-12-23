/**
 * A molecule, `.molecule`: a molecular model kit's file, and how it is read.
 *
 *   {
 *     "name": "Ethanol",
 *     "notes": "The alcohol in drinks. Where are its lone pairs?",
 *     "atoms": [
 *       { "id": "c1", "element": "C", "x": 300, "y": 220, "charge": 0, "by": "" },
 *       { "id": "o1", "element": "O", "x": 356, "y": 220, "charge": 0, "by": "" }
 *     ],
 *     "bonds": [
 *       { "id": "b1", "a": "c1", "b": "o1", "order": 1, "by": "" }
 *     ]
 *   }
 *
 * Atoms are placed on a canvas (`x`, `y` in its units); bonds join two atoms
 * BY ID, single, double or triple (`order`). Hydrogens are atoms like any
 * other: drawing them is half of learning Lewis structures. `by` is
 * `tutor` on what the tutor added.
 *
 * The name and the notes are TEXT: two people typing in them merge character
 * by character. Everything else one side wins: two people dragging one atom
 * leave it where one of them put it, two cycling one bond leave one order.
 * Atoms and bonds are told apart by `id`.
 *
 * REFERENCES ACROSS LISTS are what this format adds to the others: a bond
 * names two atoms in another list, and the text's merge knows nothing of
 * that. One student removing an atom while another bonds to it leaves a bond
 * to nothing; two students bonding the same pair leave two bonds. `read`
 * shows neither -- a bond to a missing atom is not drawn, a second bond
 * between one pair is not counted -- and `tidy.ts` takes them out of the
 * file once it has been left alone.
 */
import type { Format, JsonDocument } from "../../json/document";
import { valueOf, type Json, type Segment } from "../../json/parse";
import {
  ELEMENTS,
  bondCounts,
  electrons,
  formula,
  molarMass,
  pieces,
  problems,
  recognize,
  formatCharge,
} from "./chemistry";

/** One atom, as {@link MOLECULE} reads it from the file. */
export type Atom = {
  /** Tells atoms apart; what a bond names. */
  id: string;
  /** A symbol in `ELEMENTS` (`chemistry.ts`). An unknown one reads as carbon. */
  element: string;
  /** Where it is on the canvas, in its units ({@link WIDTH} by {@link HEIGHT}). */
  x: number;
  y: number;
  /** Its formal charge as the person set it, -3 to 3. */
  charge: number;
  /** Who made it, when it was not the person: `tutor`. Empty otherwise. */
  by: string;
  /** Where it is in the file's list: what a path says. */
  at: number;
};

/** A bond between two different atoms, as {@link MOLECULE} reads it from the file. */
export type Bond = {
  /** Tells bonds apart. */
  id: string;
  /** The id of one atom it joins. */
  a: string;
  /** The id of the other. */
  b: string;
  /** 1, 2 or 3. */
  order: number;
  /** Who made it, when it was not the person: `tutor`. Empty otherwise. */
  by: string;
  /** Where it is in the file's list: what a path says. */
  at: number;
};

/** A `.molecule` file, as {@link MOLECULE} reads it. The name and notes are text. */
export type Molecule = { name: string; notes: string; atoms: Atom[]; bonds: Bond[] };

/** A molecule as it is written: without places in lists. */
export type WrittenMolecule = { name: string; notes: string; atoms: Omit<Atom, "at">[]; bonds: Omit<Bond, "at">[] };

/** The canvas a molecule is drawn on, in its own units. */
export const WIDTH = 720;
/** See {@link WIDTH}. */
export const HEIGHT = 440;

/** A short random id for a new atom (`a…`) or bond (`b…`). */
export const newId = (prefix: string) => `${prefix}${Math.random().toString(36).slice(2, 7)}`;

/** A new atom at a point of the canvas, rounded to whole units, uncharged. */
export const newAtom = (element: string, x: number, y: number, id = newId("a")): Omit<Atom, "at"> => ({
  id,
  element,
  x: Math.round(x),
  y: Math.round(y),
  charge: 0,
  by: "",
});

/** A new bond between atoms `a` and `b`, single unless `order` says. */
export const newBond = (a: string, b: string, order = 1, id = newId("b")): Omit<Bond, "at"> => ({ id, a, b, order, by: "" });

/**
 * What a new file starts as: a water molecule, so the first thing a student
 * sees is a structure that is right -- its formula, its mass, its name and
 * the oxygen's two lone pairs -- to change, not an empty canvas.
 */
export const starter = (): WrittenMolecule => ({
  name: "Water",
  notes: "",
  atoms: [newAtom("O", 360, 200, "o1"), newAtom("H", 314, 232, "h1"), newAtom("H", 406, 232, "h2")],
  bonds: [newBond("o1", "h1", 1, "b1"), newBond("o1", "h2", 1, "b2")],
});

const text = (value: unknown) => (typeof value === "string" ? value : "");
const number = (value: unknown, least: number, most: number, otherwise: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : otherwise;
const objects = (value: unknown) =>
  (Array.isArray(value) ? value : []).map((one, at) => ({ one, at })).filter(
    (item): item is { one: Record<string, Json>; at: number } => item.one !== null && typeof item.one === "object" && !Array.isArray(item.one),
  );

/** The same pair of atoms, whichever way round a bond names them. */
export const pairOf = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);

/**
 * The molecule's format, for {@link JsonDocument}: the name and notes are
 * text; atoms and bonds are keyed by `id`; a new file is water
 * ({@link starter}); and `read` takes any JSON without throwing, drawing only
 * the bonds that join two atoms that are there (see the `Read` tests below).
 */
export const MOLECULE = {
  policy: {
    text: (path: Segment[], kind) => kind === "string" && path.length === 1 && (path[0] === "name" || path[0] === "notes"),
  },
  keyedLists: [["atoms"], ["bonds"]],
  empty: starter as unknown as () => Molecule,
  read: (value: Json | undefined): Molecule => {
    const object = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const atoms: Atom[] = [];
    const ids = new Set<string>();
    for (const { one, at } of objects(object.atoms)) {
      const id = text(one.id);
      if (id === "" || ids.has(id)) continue;
      ids.add(id);
      atoms.push({
        id,
        element: text(one.element) in ELEMENTS ? text(one.element) : "C",
        x: number(one.x, -5000, 5000, WIDTH / 2),
        y: number(one.y, -5000, 5000, HEIGHT / 2),
        charge: Math.round(number(one.charge, -3, 3, 0)),
        by: text(one.by),
        at,
      });
    }
    /** A bond to an atom that is not there, to itself, or a second one between a pair: not drawn, not counted (`tidy.ts` takes it out). */
    const bonds: Bond[] = [];
    const bondIds = new Set<string>();
    const pairs = new Set<string>();
    for (const { one, at } of objects(object.bonds)) {
      const id = text(one.id);
      const [a, b] = [text(one.a), text(one.b)];
      if (id === "" || bondIds.has(id)) continue;
      bondIds.add(id);
      if (!ids.has(a) || !ids.has(b) || a === b || pairs.has(pairOf(a, b))) continue;
      pairs.add(pairOf(a, b));
      bonds.push({ id, a, b, order: Math.round(number(one.order, 1, 3, 1)), by: text(one.by), at });
    }
    return { name: text(object.name), notes: text(object.notes), atoms, bonds };
  },
} satisfies Format<Molecule>;

/**
 * The molecule as the text says it THIS MOMENT, for a view's fields and
 * gestures: straight from the text when it reads cleanly. When it does not
 * (somebody's edit half-heard, a stray in the text), the last molecule that
 * did -- except the name and the notes, read from their own strings
 * wherever those still read whole. A field is typed as the difference
 * between what it shows and the text: typing into a name shown as it was
 * minutes ago would write everybody's typing since then away.
 */
export const current = (doc: JsonDocument<Molecule>): Molecule => {
  const projection = doc.projection;
  if (projection.root !== undefined && projection.problems.length === 0) return MOLECULE.read(valueOf(projection.root));
  const last = doc.value;
  const live = (key: "name" | "notes") => {
    const node = doc.node([key]);
    return node?.kind === "string" && node.intact && typeof node.value === "string" ? node.value : last[key];
  };
  return { ...last, name: live("name"), notes: live("notes") };
};

/**
 * Where an atom or a bond is in the file's list NOW, found by its id in the
 * text as it is -- not its `at` from the last molecule read, which is a
 * different item once somebody's insertion or removal has been heard, and
 * while the text does not read cleanly is the place it had back then. A
 * path built from a stale place removes or changes SOMEBODY ELSE'S atom.
 * Undefined when it is not there to change.
 */
export const placeOf = (doc: JsonDocument<Molecule>, list: "atoms" | "bonds", id: string): number | undefined => {
  const items = doc.node([list]);
  if (items?.kind !== "array") return undefined;
  const at = items.children.findIndex(
    (item) => item.kind === "object" && item.intact && item.children.some((child) => child.key?.name === "id" && child.value === id),
  );
  return at < 0 ? undefined : at;
};

const ORDER = ["", "single", "double", "triple"];

/**
 * A molecule as a model reads it: what it is (formula, mass, name), every
 * atom with what it is bonded to and its lone pairs, and what is wrong --
 * so the tutor can say "your carbon has five bonds" and point at which.
 */
export const describe = (molecule: Molecule) => {
  const counts = bondCounts(molecule);
  const by = new Map(molecule.atoms.map((atom) => [atom.id, atom]));
  const name = recognize(molecule);
  const groups = pieces(molecule);
  const wrong = problems(molecule);
  const lines = [
    `Molecule: ${molecule.name || "(unnamed)"}`,
    molecule.atoms.length === 0
      ? "No atoms yet."
      : `formula ${formula(molecule)}, molar mass ${molarMass(molecule)} g/mol, ${molecule.atoms.length} atoms, ${molecule.bonds.length} bonds${groups.length > 1 ? `, in ${groups.length} separate pieces` : ""}${name ? `; this is ${name}` : ""}`,
  ];
  if (molecule.notes) lines.push(`notes: ${molecule.notes}`);
  if (molecule.atoms.length > 0) {
    lines.push(`atoms (atoms[i] in the file; bonds name atoms by id; x right, y down on a ${WIDTH}x${HEIGHT} canvas):`);
    for (const atom of molecule.atoms) {
      const count = electrons(atom.element, counts.get(atom.id) ?? 0, atom.charge);
      const neighbors = molecule.bonds
        .filter((bond) => bond.a === atom.id || bond.b === atom.id)
        .map((bond) => {
          const other = by.get(bond.a === atom.id ? bond.b : bond.a)!;
          return `${other.element} ${other.id} (${ORDER[bond.order]})`;
        });
      lines.push(
        `[${atom.at}] ${atom.element} ${atom.id} at (${Math.round(atom.x)}, ${Math.round(atom.y)})${atom.charge ? `, charge ${formatCharge(atom.charge)}` : ""}${atom.by ? `, added by ${atom.by}` : ""}: ` +
          `${neighbors.length ? `bonded to ${neighbors.join(", ")}` : "no bonds"}; ${count.lonePairs} lone pair${count.lonePairs === 1 ? "" : "s"}${count.unpaired ? " and an unpaired electron" : ""}`,
      );
    }
    lines.push(`bonds: ${molecule.bonds.map((bond) => `[${bond.at}] ${bond.a}${["", "-", "=", "#"][bond.order]}${bond.b}`).join(", ") || "none"}`);
  }
  lines.push(wrong.length === 0 ? "every atom's bonds add up." : `problems:\n${wrong.map((one) => `- ${one.element} ${one.atom}: ${one.message}`).join("\n")}`);
  return lines.join("\n");
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { beginEmpty, describeSample, everyPair, fillTogether, holdsUp, race, together, tutorUndo } from "./format.harness";

declare namespace MoleculeFile {
  /** an empty file begins as water: readable, valid, named */
  export type Start = Expect<Invoke<typeof beginEmpty, []>, "=", { hasBegun: true; valid: true; formula: "H2O"; name: "water" }>;

  /** what the tutor reads: formula, each atom's bonds and lone pairs, and what is wrong */
  export type Description = Expect<
    Invoke<typeof describeSample, []>,
    "=",
    "Molecule: Methane, nearly\nformula CH3, molar mass 15.03 g/mol, 4 atoms, 3 bonds\nnotes: one hydrogen short\natoms (atoms[i] in the file; bonds name atoms by id; x right, y down on a 720x440 canvas):\n[0] C c at (300, 200): bonded to H h1 (single), H h2 (single), H h3 (single); 0 lone pairs and an unpaired electron\n[1] H h1 at (300, 150): bonded to C c (single); 0 lone pairs\n[2] H h2 at (250, 200): bonded to C c (single); 0 lone pairs\n[3] H h3 at (350, 200): bonded to C c (single); 0 lone pairs\nbonds: [0] c-h1, [1] c-h2, [2] c-h3\nproblems:\n- C c: This carbon has 3 bonds (a double bond counts as 2); carbon makes 4 -- it needs 1 more bond (or hydrogens)."
  >;

  /** two people at once, heard, and settled: the same molecule for both, valid, no bond to nothing, no pair bonded twice */
  export type Together = Table<
    typeof together,
    [
      /** typing in the name at once: both kept */
      [
        args: [{ name: "Big "; at: 0 }, { name: "!"; at: 5 }],
        expected: { same: true; valid: true; clean: true; name: "Big Water!"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1-h1,b2:o1-h2" },
      ],
      /** one removes an atom while the other bonds to it: the atom stays removed, and the bond goes with it */
      [
        args: [{ remove: "h2" }, { place: "C"; id: "c9"; x: 450; y: 260; bondTo: "h2" }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,c9:C"; bonds: "b1:o1-h1" },
      ],
      /** one removes an atom while the other bonds two atoms that exist to it, in one go */
      [
        args: [{ remove: "o1" }, { bond: ["h1", "o1"]; id: "x1" }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "h1:H,h2:H"; bonds: "" },
      ],
      /** both bond the same pair at once: one bond */
      [
        args: [{ bond: ["h1", "h2"]; id: "x1" }, { bond: ["h2", "h1"]; id: "x2" }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1-h1,b2:o1-h2,x1:h1-h2" },
      ],
      /** both cycle one bond's order: one order, never a glued number */
      [
        args: [{ cycle: "b1" }, { cycle: "b1" }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1=h1,b2:o1-h2" },
      ],
      /** both drag one atom: it is where one of them put it */
      [
        args: [{ drag: "h1"; x: 100; y: 100 }, { drag: "h1"; x: 500; y: 300 }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1-h1,b2:o1-h2" },
      ],
      /** one changes an atom's element while the other unbonds it: both */
      [
        args: [{ element: "h1"; to: "F" }, { unbond: "b1" }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:F,h2:H"; bonds: "b2:o1-h2" },
      ],
      /** both fill in hydrogens at once: one set, not two */
      [
        args: [{ fill: true }, { fill: true }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1-h1,b2:o1-h2" },
      ],
      /** the tutor adds a bond by path while a person types the notes: both */
      [
        args: [{ tutor: [{ op: "insert"; path: "bonds"; value: { id: "t1"; a: "h1"; b: "h2"; order: 1; by: "tutor" } }] }, { notes: "hi"; at: 0 }],
        expected: { same: true; valid: true; clean: true; name: "Water"; atoms: "o1:O,h1:H,h2:H"; bonds: "b1:o1-h1,b2:o1-h2,t1:h1-h2" },
      ],
    ]
  >;

  /** five people at once on one molecule, then heard and settled: what one person's removal of the oxygen does to everyone's bonds to it */
  export type Race = Expect<Invoke<typeof race, []>, "=", { same: true; valid: true; clean: true; atoms: 6; oxygen: false; bondsToNothing: 0 }>;

  /** two fill hydrogens on a bare carbon at once: four hydrogens, as methane has */
  export type JointFill = Expect<Invoke<typeof fillTogether, []>, "=", { same: true; formula: "CH4"; name: "methane" }>;

  /** the tutor's change taken back alone, the person's typing kept */
  export type TutorUndo = Expect<Invoke<typeof tutorUndo, []>, "=", { before: "o1:O,h1:H,h2:H,t1:C"; after: "o1:O,h1:H,h2:H"; name: "Water!" }>;

  /** every pair of the things people do to a molecule, at once: one valid molecule, nothing left pointing at nothing */
  export type EveryPair = Configure<{ timeout: 30_000 }, Expect<Invoke<typeof everyPair, []>, "=", { tried: 484; bad: [] }>>;

  /**
   * two, three and five people doing anything for 30 rounds, a client now and
   * then tidying while the others go on: nobody diverges, the file stays a
   * molecule, once settled no bond points at nothing and no pair is bonded
   * twice -- and NOTHING ANYBODY DID IS LOST: every character typed is there
   * unless somebody erased it, every atom unless somebody removed it, every
   * bond unless somebody unbonded it or removed one of its atoms
   */
  export type Soak = Configure<
    { timeout: 120_000 },
    Table<
      typeof holdsUp,
      [
        [args: [seeds: 20, rounds: 30, hear: 0.9, most: 0, crowd: 2], expected: { diverged: 0; fewInvalid: true; untidy: 0; lostTyping: 0; lostAtoms: 0; lostBonds: 0 }],
        [args: [seeds: 15, rounds: 30, hear: 0.7, most: 0, crowd: 3], expected: { diverged: 0; fewInvalid: true; untidy: 0; lostTyping: 0; lostAtoms: 0; lostBonds: 0 }],
        [args: [seeds: 8, rounds: 30, hear: 0.5, most: 0, crowd: 5], expected: { diverged: 0; fewInvalid: true; untidy: 0; lostTyping: 0; lostAtoms: 0; lostBonds: 0 }],
      ]
    >
  >;
}

declare namespace MOLECULE {
  /** reading a file: junk is skipped, numbers are brought into range, and a bond is drawn only between two different atoms that are there */
  export type Read = Table<
    typeof MOLECULE.read,
    [
      /** an unknown element is carbon, a missing place the canvas's middle, a charge a whole number from -3 to 3; the first copy of an id is the one read */
      [
        args: [value: { name: "M"; atoms: [{ id: "c"; element: "Xx"; charge: 5.4 }, { id: "c"; element: "O" }, { element: "N" }] }],
        expected: { name: "M"; notes: ""; atoms: [{ id: "c"; element: "C"; x: 360; y: 220; charge: 3; by: ""; at: 0 }]; bonds: [] },
      ],
      /**
       * a bond to an atom that is not there, to itself, or a second one
       * between a pair is not drawn; an order is 1 to 3; a bond id is read once
       */
      [
        args: [
          value: {
            atoms: [{ id: "o1"; element: "O"; x: 0; y: 0 }, { id: "h1"; element: "H"; x: 0; y: 0 }, { id: "h2"; element: "H"; x: 0; y: 0 }];
            bonds: [
              { id: "b1"; a: "o1"; b: "h1"; order: 2 },
              { id: "b2"; a: "h1"; b: "o1" },
              { id: "b3"; a: "o1"; b: "gone" },
              { id: "b4"; a: "h2"; b: "h2" },
              { id: "b1"; a: "o1"; b: "h2" },
              { id: "b5"; a: "o1"; b: "h2"; order: 9 },
            ];
          },
        ],
        expected: {
          name: "";
          notes: "";
          atoms: [
            { id: "o1"; element: "O"; x: 0; y: 0; charge: 0; by: ""; at: 0 },
            { id: "h1"; element: "H"; x: 0; y: 0; charge: 0; by: ""; at: 1 },
            { id: "h2"; element: "H"; x: 0; y: 0; charge: 0; by: ""; at: 2 },
          ];
          bonds: [{ id: "b1"; a: "o1"; b: "h1"; order: 2; by: ""; at: 0 }, { id: "b5"; a: "o1"; b: "h2"; order: 3; by: ""; at: 5 }];
        },
      ],
    ]
  >;
}
