/**
 * The chemistry a molecule builder teaches, as pure functions: what each
 * element is, how many bonds it wants, the formula and molar mass of what is
 * built, which atoms are bonded wrongly, where the lone pairs go, and the
 * names of a few molecules a student will build in their first weeks.
 *
 * THE ELECTRON COUNT behind every check is the one taught with Lewis
 * structures. For an atom with `V` valence electrons, `S` bonds (a double
 * bond counts two) and a formal charge `q`, the electrons it keeps for
 * itself are
 *
 *   L = V - q - S        (the formal-charge formula, turned round)
 *
 * and it is happy when it ends up with a full shell: `L + 2S` is 8 (2 for
 * hydrogen; boron is content with 6; from the third row on, atoms may hold
 * more -- sulfur's six bonds in SF6). `L < 0` is "more bonds than it has
 * electrons for": the carbon with five bonds. `L` odd is an unpaired
 * electron. Lone pairs are `L / 2`, and are what the Lewis view draws.
 *
 * Metals (Li, Na, K, Mg, Ca) give their electrons away instead: bonds plus
 * charge make their valence -- Na with one bond, or Na+ with none.
 */

export type Element = {
  symbol: string;
  name: string;
  /** Standard atomic weight, g/mol. */
  mass: number;
  /** Valence electrons. */
  valence: number;
  /** Electrons around it when it is content: 2 for H, 6 for B, 8 otherwise. */
  shell: number;
  /** The most it can hold: an expanded octet from the third row on. */
  most: number;
  metal?: boolean;
  /** How it is drawn: a CPK-like fill, and dark or light lettering on it. */
  color: string;
  ink: string;
};

const e = (symbol: string, name: string, mass: number, valence: number, shell: number, most: number, color: string, ink = "#fff", metal = false): Element => ({
  symbol,
  name,
  mass,
  valence,
  shell,
  most,
  color,
  ink,
  ...(metal ? { metal } : {}),
});

/** The elements the kit has, in the order the palette shows them. */
export const ELEMENTS: Record<string, Element> = Object.fromEntries(
  [
    e("H", "hydrogen", 1.008, 1, 2, 2, "#f8fafc", "#1f2937"),
    e("C", "carbon", 12.011, 4, 8, 8, "#374151"),
    e("N", "nitrogen", 14.007, 5, 8, 8, "#2563eb"),
    e("O", "oxygen", 15.999, 6, 8, 8, "#dc2626"),
    e("F", "fluorine", 18.998, 7, 8, 8, "#65a30d"),
    e("Cl", "chlorine", 35.45, 7, 8, 12, "#16a34a"),
    e("Br", "bromine", 79.904, 7, 8, 12, "#9a3412"),
    e("I", "iodine", 126.904, 7, 8, 14, "#7e22ce"),
    e("S", "sulfur", 32.06, 6, 8, 12, "#eab308", "#1f2937"),
    e("P", "phosphorus", 30.974, 5, 8, 10, "#ea580c"),
    e("B", "boron", 10.81, 3, 6, 8, "#f9a8d4", "#1f2937"),
    e("Si", "silicon", 28.085, 4, 8, 12, "#a8a29e", "#1f2937"),
    e("Li", "lithium", 6.94, 1, 0, 0, "#a78bfa", "#fff", true),
    e("Na", "sodium", 22.99, 1, 0, 0, "#8b5cf6", "#fff", true),
    e("K", "potassium", 39.098, 1, 0, 0, "#6d28d9", "#fff", true),
    e("Mg", "magnesium", 24.305, 2, 0, 0, "#15803d", "#fff", true),
    e("Ca", "calcium", 40.078, 2, 0, 0, "#4d7c0f", "#fff", true),
  ].map((one) => [one.symbol, one]),
);

/** What chemistry needs of a molecule: atoms, and bonds between them by id. */
export type AtomLike = { id: string; element: string; x: number; y: number; charge: number };
/** A bond between atoms `a` and `b` by id; `order` 1 to 3. */
export type BondLike = { id: string; a: string; b: string; order: number };
/** A molecule as chemistry reads it: a `Molecule` (`format.ts`) is one. */
export type Structure = { atoms: AtomLike[]; bonds: BondLike[] };

/** Bonds per atom, a double counting two. */
export const bondCounts = (structure: Structure) => {
  const counts = new Map(structure.atoms.map((atom) => [atom.id, 0]));
  for (const bond of structure.bonds) {
    if (counts.has(bond.a)) counts.set(bond.a, counts.get(bond.a)! + bond.order);
    if (counts.has(bond.b)) counts.set(bond.b, counts.get(bond.b)! + bond.order);
  }
  return counts;
};

/** One atom's electrons, by the Lewis count: what {@link electrons} works out. */
export type Electrons = {
  /** Bonds, a double counting two. */
  bonds: number;
  /** Bonds it usually makes with this charge: 4 for carbon, 3 for N, 4 for N+. */
  usualBonds: number;
  /** Electrons it keeps: lone pairs times two, plus one if unpaired. Negative: more bonds than it has electrons for. */
  keptElectrons: number;
  /** Pairs it keeps that bond to nothing: what the Lewis view draws. */
  lonePairs: number;
  /** Whether one electron is left over: a radical. */
  unpaired: boolean;
  /** `ok`, or what is wrong. */
  state: "ok" | "too-many" | "too-few";
};

/** One atom's electrons, by the Lewis count (see the top of this file). */
export const electrons = (element: string, bonds: number, charge: number): Electrons => {
  const elementInfo = ELEMENTS[element] ?? ELEMENTS.C;
  const keptElectrons = elementInfo.valence - charge - bonds;
  if (elementInfo.metal) {
    const usualBonds = elementInfo.valence - charge;
    return {
      bonds,
      usualBonds,
      keptElectrons: Math.max(0, keptElectrons),
      lonePairs: 0,
      unpaired: false,
      state: bonds === usualBonds ? "ok" : bonds > usualBonds ? "too-many" : "too-few",
    };
  }
  const usualBonds = Math.max(0, elementInfo.shell - (elementInfo.valence - charge));
  const around = keptElectrons + 2 * bonds;
  const state = keptElectrons < 0 || around > elementInfo.most ? "too-many" : around < elementInfo.shell ? "too-few" : "ok";
  return {
    bonds,
    usualBonds,
    keptElectrons,
    lonePairs: keptElectrons > 0 ? Math.floor(keptElectrons / 2) : 0,
    unpaired: keptElectrons > 0 && keptElectrons % 2 === 1,
    state,
  };
};

/** An atom whose bonds do not add up: its id, its element, which way it is wrong, and that in words. */
export type Problem = { atom: string; element: string; state: "too-many" | "too-few"; message: string };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The atoms whose bonds do not add up, each said as a student would want to
 * hear it -- "this carbon has 5 bonds; carbon makes 4".
 */
export const problems = (structure: Structure): Problem[] => {
  const counts = bondCounts(structure);
  const out: Problem[] = [];
  for (const atom of structure.atoms) {
    const elementInfo = ELEMENTS[atom.element];
    if (!elementInfo) continue;
    const count = electrons(atom.element, counts.get(atom.id) ?? 0, atom.charge);
    if (count.state === "ok") continue;
    const chargeNote = atom.charge === 0 ? "" : ` with a charge of ${formatCharge(atom.charge)}`;
    const has = `has ${plural(count.bonds, "bond")}${count.bonds > 0 ? " (a double bond counts as 2)" : ""}`;
    const description =
      count.state === "too-many"
        ? `This ${elementInfo.name} ${has}; ${elementInfo.name}${chargeNote} makes ${count.usualBonds}.`
        : `This ${elementInfo.name} ${has}; ${elementInfo.name}${chargeNote} makes ${count.usualBonds} -- it needs ${plural(count.usualBonds - count.bonds, "more bond")}${elementInfo.symbol !== "H" ? " (or hydrogens)" : ""}.`;
    out.push({ atom: atom.id, element: atom.element, state: count.state, message: description });
  }
  return out;
};

/** `+1` as chemists write a charge: `+`, `2-`. */
export const formatCharge = (charge: number) => (charge === 0 ? "0" : `${Math.abs(charge) === 1 ? "" : Math.abs(charge)}${charge > 0 ? "+" : "-"}`);

/** One element of a formula and how many of its atoms there are. */
export type FormulaPart = { symbol: string; count: number };

/**
 * The molecular formula in HILL ORDER, the order every textbook and database
 * uses: carbon first, then hydrogen, then the rest alphabetically -- or,
 * with no carbon, everything alphabetically (so ammonia is H3N).
 */
export const formulaParts = (structure: Structure): FormulaPart[] => {
  const counts = new Map<string, number>();
  for (const atom of structure.atoms) counts.set(atom.element, (counts.get(atom.element) ?? 0) + 1);
  const symbols = [...counts.keys()].sort();
  const orderedSymbols = counts.has("C") ? ["C", ...(counts.has("H") ? ["H"] : []), ...symbols.filter((one) => one !== "C" && one !== "H")] : symbols;
  return orderedSymbols.map((symbol) => ({ symbol, count: counts.get(symbol)! }));
};

/** The molecule's net charge: its atoms' formal charges, added. */
export const charge = (structure: Structure) => structure.atoms.reduce((sum, atom) => sum + atom.charge, 0);

/** The formula as plain text: `C2H6O`, `H3O+`. */
export const formula = (structure: Structure) => {
  const parts = formulaParts(structure)
    .map(({ symbol, count }) => (count === 1 ? symbol : `${symbol}${count}`))
    .join("");
  const total = charge(structure);
  return total === 0 ? parts : `${parts}${formatCharge(total)}`;
};

/** Molar mass in g/mol, to two decimals. */
export const molarMass = (structure: Structure) =>
  Math.round(structure.atoms.reduce((sum, atom) => sum + (ELEMENTS[atom.element]?.mass ?? 0), 0) * 100) / 100;

/** Groups of atoms joined by bonds: two pieces on the canvas are two molecules. */
export const pieces = (structure: Structure): string[][] => {
  const parent = new Map(structure.atoms.map((atom) => [atom.id, atom.id]));
  const find = (id: string): string => {
    let at = id;
    while (parent.get(at) !== at) at = parent.get(at)!;
    return at;
  };
  for (const bond of structure.bonds) if (parent.has(bond.a) && parent.has(bond.b)) parent.set(find(bond.a), find(bond.b));
  const groups = new Map<string, string[]>();
  for (const atom of structure.atoms) {
    const root = find(atom.id);
    groups.set(root, [...(groups.get(root) ?? []), atom.id]);
  }
  return [...groups.values()];
};

const areBonded = (structure: Structure, from: string, to: string) => {
  const at = new Map(structure.atoms.map((atom) => [atom.id, atom.element]));
  return structure.bonds.some((bond) => (at.get(bond.a) === from && at.get(bond.b) === to) || (at.get(bond.a) === to && at.get(bond.b) === from));
};
const hasDouble = (structure: Structure, from: string, to: string) => {
  const at = new Map(structure.atoms.map((atom) => [atom.id, atom.element]));
  return structure.bonds.some(
    (bond) => bond.order === 2 && ((at.get(bond.a) === from && at.get(bond.b) === to) || (at.get(bond.a) === to && at.get(bond.b) === from)),
  );
};

/** Molecules a first chemistry course meets, by formula -- and, where two share one, by what is bonded to what. */
const KNOWN_MOLECULES: [formula: string, name: string, fits?: (structure: Structure) => boolean][] = [
  ["H2O", "water"],
  ["CO2", "carbon dioxide"],
  ["CO", "carbon monoxide"],
  ["CH4", "methane"],
  ["C2H6", "ethane"],
  ["C3H8", "propane"],
  ["C4H10", "butane"],
  ["C2H4", "ethene (ethylene)"],
  ["C2H2", "ethyne (acetylene)"],
  ["H3N", "ammonia"],
  ["H2", "hydrogen gas"],
  ["O2", "oxygen gas"],
  ["N2", "nitrogen gas"],
  ["Cl2", "chlorine gas"],
  ["F2", "fluorine gas"],
  ["O3", "ozone"],
  ["ClH", "hydrogen chloride"],
  ["FH", "hydrogen fluoride"],
  ["H2O2", "hydrogen peroxide"],
  ["H2S", "hydrogen sulfide"],
  ["CHN", "hydrogen cyanide"],
  ["CH4O", "methanol"],
  ["CH2O", "formaldehyde"],
  ["CH2O2", "formic acid"],
  ["C2H6O", "ethanol", (s) => areBonded(s, "O", "H")],
  ["C2H6O", "dimethyl ether", (s) => !areBonded(s, "O", "H")],
  ["C2H4O2", "acetic acid", (s) => areBonded(s, "O", "H") && hasDouble(s, "C", "O")],
  ["C3H6O", "acetone", (s) => !areBonded(s, "O", "H") && hasDouble(s, "C", "O")],
  ["CH4N2O", "urea"],
  ["O2S", "sulfur dioxide"],
  ["H2O4S", "sulfuric acid"],
  ["ClNa", "sodium chloride"],
  ["BF3", "boron trifluoride"],
  ["F6S", "sulfur hexafluoride"],
  ["Cl5P", "phosphorus pentachloride"],
];

/**
 * The molecule's name, when it is one a course meets and it is built right:
 * one piece, every atom's bonds adding up, no charge. Undefined otherwise --
 * a structure that is not finished is not yet water.
 */
export const recognize = (structure: Structure): string | undefined => {
  if (structure.atoms.length === 0 || pieces(structure).length !== 1 || charge(structure) !== 0 || problems(structure).length > 0) return undefined;
  const formulaText = formula(structure);
  return KNOWN_MOLECULES.find(([one, , fits]) => one === formulaText && (fits?.(structure) ?? true))?.[1];
};

/** Directions (degrees, 0 = right, 90 = down, as the screen has it) from one atom to each atom bonded to it. */
export const bondAngles = (structure: Structure, id: string) => {
  const at = new Map(structure.atoms.map((atom) => [atom.id, atom]));
  const self = at.get(id);
  if (!self) return [];
  const angles: number[] = [];
  for (const bond of structure.bonds) {
    const other = bond.a === id ? at.get(bond.b) : bond.b === id ? at.get(bond.a) : undefined;
    if (other && (other.x !== self.x || other.y !== self.y)) angles.push(((Math.atan2(other.y - self.y, other.x - self.x) * 180) / Math.PI + 360) % 360);
  }
  return angles;
};

/**
 * `count` directions in the widest gaps between `occupiedAngles` ones -- where lone
 * pairs are drawn, and where filled-in hydrogens go: opposite a single bond,
 * then at right angles, the way Lewis structures are drawn by hand. With
 * nothing taken, the first goes up.
 */
export const openAngles = (occupiedAngles: number[], count: number): number[] => {
  const all = occupiedAngles.map((one) => ((one % 360) + 360) % 360);
  const out: number[] = [];
  for (let n = 0; n < count; n++) {
    let angle: number;
    if (all.length === 0) angle = 270;
    else {
      const sortedAngles = [...all].sort((a, b) => a - b);
      let best = { from: sortedAngles[sortedAngles.length - 1], gap: sortedAngles[0] + 360 - sortedAngles[sortedAngles.length - 1] };
      for (let i = 1; i < sortedAngles.length; i++) {
        const gap = sortedAngles[i] - sortedAngles[i - 1];
        if (gap > best.gap + 1e-9) best = { from: sortedAngles[i - 1], gap };
      }
      angle = Math.round(((best.from + best.gap / 2) % 360) * 1000) / 1000;
    }
    all.push(angle);
    out.push(angle);
  }
  return out;
};

/** How far apart bonded atoms are drawn. */
export const BOND_LENGTH = 56;

/**
 * Hydrogens on every atom that wants more bonds, in its open directions --
 * new atoms and the single bonds to them. Their ids come from the atom they
 * are on (`<atom>h1`, `<atom>h2` ...), so two students pressing "fill in
 * hydrogens" at the same moment write the SAME atoms, and the copies are
 * settled away as one (a keyed list keeps one of each id) instead of every
 * carbon ending up with eight hydrogens.
 */
export const missingHydrogens = (structure: Structure) => {
  const counts = bondCounts(structure);
  const ids = new Set([...structure.atoms.map((atom) => atom.id), ...structure.bonds.map((bond) => bond.id)]);
  const atoms: AtomLike[] = [];
  const bonds: BondLike[] = [];
  for (const atom of structure.atoms) {
    const elementInfo = ELEMENTS[atom.element];
    if (!elementInfo || elementInfo.metal || atom.element === "H") continue;
    const count = electrons(atom.element, counts.get(atom.id) ?? 0, atom.charge);
    const missing = count.usualBonds - count.bonds;
    if (missing <= 0) continue;
    const angles = openAngles(bondAngles(structure, atom.id), missing);
    let n = 1;
    for (const angle of angles) {
      while (ids.has(`${atom.id}h${n}`) || ids.has(`${atom.id}h${n}b`)) n++;
      const id = `${atom.id}h${n}`;
      ids.add(id);
      ids.add(`${id}b`);
      const radians = (angle * Math.PI) / 180;
      atoms.push({
        id,
        element: "H",
        x: Math.round(atom.x + Math.cos(radians) * BOND_LENGTH * 0.8),
        y: Math.round(atom.y + Math.sin(radians) * BOND_LENGTH * 0.8),
        charge: 0,
      });
      bonds.push({ id: `${id}b`, a: atom.id, b: id, order: 1 });
    }
  }
  return { atoms, bonds };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { buildSample, check, fillIn, nameSamples } from "./chemistry.harness";

declare namespace Chemistry {
  /** formula in Hill order, molar mass, and the problems, for a few things a student builds */
  export type Samples = Table<
    typeof buildSample,
    [
      /** water: H2O, 18.02, nothing wrong, two lone pairs on the oxygen */
      [args: ["water"], expected: { formula: "H2O"; mass: 18.02; problems: []; name: "water"; lonePairs: "O:2 H:0 H:0" }],
      /** ethanol, carbon first, then hydrogen, then the rest */
      [args: ["ethanol"], expected: { formula: "C2H6O"; mass: 46.07; problems: []; name: "ethanol"; lonePairs: "C:0 C:0 O:2 H:0 H:0 H:0 H:0 H:0 H:0" }],
      /** dimethyl ether has ethanol's formula, and is told apart by what the oxygen is bonded to */
      [args: ["ether"], expected: { formula: "C2H6O"; mass: 46.07; problems: []; name: "dimethyl ether"; lonePairs: "C:0 O:2 C:0 H:0 H:0 H:0 H:0 H:0 H:0" }],
      /** no carbon: alphabetical, so ammonia is H3N */
      [args: ["ammonia"], expected: { formula: "H3N"; mass: 17.03; problems: []; name: "ammonia"; lonePairs: "N:1 H:0 H:0 H:0" }],
      /** CO2 needs its double bonds: with singles, each oxygen and the carbon are short */
      [
        args: ["co2-single"],
        expected: {
          formula: "CO2";
          mass: 44.01;
          problems: [
            "This carbon has 2 bonds (a double bond counts as 2); carbon makes 4 -- it needs 2 more bonds (or hydrogens).",
            "This oxygen has 1 bond (a double bond counts as 2); oxygen makes 2 -- it needs 1 more bond (or hydrogens).",
            "This oxygen has 1 bond (a double bond counts as 2); oxygen makes 2 -- it needs 1 more bond (or hydrogens).",
          ];
          name: undefined;
          lonePairs: "C:1 O:2 O:2";
        },
      ],
      /** the carbon with five bonds */
      [
        args: ["five-bonds"],
        expected: {
          formula: "CH5";
          mass: 17.05;
          problems: ["This carbon has 5 bonds (a double bond counts as 2); carbon makes 4."];
          name: undefined;
          lonePairs: "C:0 H:0 H:0 H:0 H:0 H:0";
        },
      ],
      /** ammonium: nitrogen with four bonds is right with a charge of +1, and the formula carries it */
      [args: ["ammonium"], expected: { formula: "H4N+"; mass: 18.04; problems: []; name: undefined; lonePairs: "N:0 H:0 H:0 H:0 H:0" }],
      /** sulfur may hold more than eight: SF6 is fine */
      [args: ["sf6"], expected: { formula: "F6S"; mass: 146.05; problems: []; name: "sulfur hexafluoride"; lonePairs: "S:0 F:3 F:3 F:3 F:3 F:3 F:3" }],
      /** two waters side by side are two pieces, so not named */
      [args: ["two-waters"], expected: { formula: "H4O2"; mass: 36.03; problems: []; name: undefined; lonePairs: "O:2 H:0 H:0 O:2 H:0 H:0" }],
    ]
  >;

  /** the electron count for one atom: [element, bonds, charge] */
  export type Check = Table<
    typeof check,
    [
      [args: ["C", 4, 0], expected: "ok, wants 4, 0 pairs"],
      [args: ["C", 3, 0], expected: "too-few, wants 4, 0 pairs, unpaired"],
      [args: ["C", 3, -1], expected: "ok, wants 3, 1 pairs"],
      [args: ["O", 1, -1], expected: "ok, wants 1, 3 pairs"],
      [args: ["O", 3, 1], expected: "ok, wants 3, 1 pairs"],
      [args: ["B", 3, 0], expected: "ok, wants 3, 0 pairs"],
      [args: ["H", 2, 0], expected: "too-many, wants 1, 0 pairs"],
      [args: ["Na", 0, 1], expected: "ok, wants 0, 0 pairs"],
      [args: ["Na", 1, 0], expected: "ok, wants 1, 0 pairs"],
      [args: ["Cl", 1, 0], expected: "ok, wants 1, 3 pairs"],
    ]
  >;

  /** filling in hydrogens: a bare carbon becomes methane, two bonded carbons ethane, and the ids are the atom's */
  export type HydrogenFill = Table<
    typeof fillIn,
    [
      [args: ["C"], expected: { formula: "CH4"; name: "methane"; ids: "ch1,ch2,ch3,ch4" }],
      [args: ["CC"], expected: { formula: "C2H6"; name: "ethane"; ids: "c1h1,c1h2,c1h3,c2h1,c2h2,c2h3" }],
      [args: ["CO"], expected: { formula: "CH4O"; name: "methanol"; ids: "c1h1,c1h2,c1h3,o1h1" }],
      /** filled twice: nothing more, since nothing wants a bond */
      [args: ["CC", 2], expected: { formula: "C2H6"; name: "ethane"; ids: "c1h1,c1h2,c1h3,c2h1,c2h2,c2h3" }],
    ]
  >;

  /** names, only once the molecule is right */
  export type Names = Expect<Invoke<typeof nameSamples, []>, "=", ["oxygen gas", undefined, "carbon dioxide", "acetic acid"]>;
}
