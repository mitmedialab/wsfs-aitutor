/** What `chemistry.ts`'s tests call. Imported by `chemistry.ts` as a type only. */
import {
  bondCounts,
  electrons,
  filledHydrogens,
  formula,
  molarMass,
  problems,
  recognise,
  type AtomLike,
  type BondLike,
  type Structure,
} from "./chemistry";

/**
 * A structure from a short spelling: atoms as `id:Element` (`+`/`-` after
 * for a charge), bonds as `a-b`, `a=b`, `a#b`.
 */
export const spelled = (atoms: string, bonds: string): Structure => ({
  atoms: atoms.split(/\s+/).filter(Boolean).map((one, n): AtomLike => {
    const [, id, element, sign] = /^(\w+):([A-Z][a-z]?)([+-]?)$/.exec(one)!;
    return { id, element, x: n * 40, y: 0, charge: sign === "+" ? 1 : sign === "-" ? -1 : 0 };
  }),
  bonds: bonds.split(/\s+/).filter(Boolean).map((one, n): BondLike => {
    const [, a, kind, b] = /^(\w+)([-=#])(\w+)$/.exec(one)!;
    return { id: `b${n}`, a, b, order: kind === "-" ? 1 : kind === "=" ? 2 : 3 };
  }),
});

const SAMPLES: Record<string, Structure> = {
  water: spelled("o:O h1:H h2:H", "o-h1 o-h2"),
  ethanol: spelled("c1:C c2:C o:O h1:H h2:H h3:H h4:H h5:H h6:H", "c1-c2 c2-o o-h6 c1-h1 c1-h2 c1-h3 c2-h4 c2-h5"),
  ether: spelled("c1:C o:O c2:C h1:H h2:H h3:H h4:H h5:H h6:H", "c1-o o-c2 c1-h1 c1-h2 c1-h3 c2-h4 c2-h5 c2-h6"),
  ammonia: spelled("n:N h1:H h2:H h3:H", "n-h1 n-h2 n-h3"),
  "co2-single": spelled("c:C o1:O o2:O", "c-o1 c-o2"),
  "five-bonds": spelled("c:C h1:H h2:H h3:H h4:H h5:H", "c-h1 c-h2 c-h3 c-h4 c-h5"),
  ammonium: spelled("n:N+ h1:H h2:H h3:H h4:H", "n-h1 n-h2 n-h3 n-h4"),
  sf6: spelled("s:S f1:F f2:F f3:F f4:F f5:F f6:F", "s-f1 s-f2 s-f3 s-f4 s-f5 s-f6"),
  "two-waters": spelled("o:O h1:H h2:H p:O h3:H h4:H", "o-h1 o-h2 p-h3 p-h4"),
};

/** A sample's formula, mass, problems, name, and lone pairs per atom. */
export const built = (name: string) => {
  const structure = SAMPLES[name];
  const counts = bondCounts(structure);
  return {
    formula: formula(structure),
    mass: molarMass(structure),
    problems: problems(structure).map((one) => one.message),
    name: recognise(structure),
    lonePairs: structure.atoms.map((atom) => `${atom.element}:${electrons(atom.element, counts.get(atom.id) ?? 0, atom.charge).lonePairs}`).join(" "),
  };
};

/** One atom's count, in a line. */
export const check = (element: string, bonds: number, charge: number) => {
  const count = electrons(element, bonds, charge);
  return `${count.state}, wants ${count.wants}, ${count.lonePairs} pairs${count.unpaired ? ", unpaired" : ""}`;
};

/** Hydrogens filled in, `times` times over, on `C` (one carbon), `CC` or `CO`. */
export const filled = (start: "C" | "CC" | "CO", times = 1) => {
  let structure = start === "C" ? spelled("c:C", "") : start === "CC" ? spelled("c1:C c2:C", "c1-c2") : spelled("c1:C o1:O", "c1-o1");
  const added: string[] = [];
  for (let n = 0; n < times; n++) {
    const more = filledHydrogens(structure);
    added.push(...more.atoms.map((atom) => atom.id));
    structure = { atoms: [...structure.atoms, ...more.atoms], bonds: [...structure.bonds, ...more.bonds] };
  }
  return { formula: formula(structure), name: recognise(structure), ids: added.join(",") };
};

/** O=O, O-O, O=C=O, and acetic acid, named. */
export const named = () => [
  recognise(spelled("a:O b:O", "a=b")),
  recognise(spelled("a:O b:O", "a-b")),
  recognise(spelled("a:O c:C b:O", "a=c c=b")),
  recognise(spelled("c1:C c2:C o1:O o2:O h1:H h2:H h3:H h4:H", "c1-c2 c2=o1 c2-o2 o2-h4 c1-h1 c1-h2 c1-h3")),
];
