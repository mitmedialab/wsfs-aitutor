/**
 * What a circuit does: the current through every part and the voltage at
 * every point, for steady DC -- what a meter would read.
 *
 * HOW. Wires, closed switches and ammeters are perfect conductors, so every
 * point they join is ONE node, at one voltage (union-find). Between nodes,
 * resistors and bulbs obey Ohm's law and batteries hold their voltage:
 * modified nodal analysis, one dense solve (circuits here have tens of
 * parts). One node of each connected piece is 0 V -- the negative terminal
 * of its first battery, as a student's meter would be clipped on.
 *
 * Then the current in each WIRE, which nodal analysis does not give: inside
 * a node the current that the parts at each point take in or give out has to
 * flow through the wires there. With the wires as equal tiny resistances,
 * that is one more small solve per node -- exact for wires in a line or a
 * tree, an even split for wires side by side, which is what real ones do.
 *
 * WHAT CAN GO WRONG, and is said rather than solved:
 *   short      a battery's two ends joined by wire alone -- in a real circuit
 *              a huge current and a hot wire; here it is marked and left out
 *   conflict   batteries in a loop with nothing to drop voltage across (two
 *              in parallel): no single answer; the later one is left out
 *   bypassed   a resistor or bulb whose ends a wire joins: no current through
 *              it, and its bulb stays dark -- correct, and often a surprise
 *   open       a battery with no complete loop: nothing flows
 *   loose      a part's end that touches nothing
 *
 * Pure: a list of parts in, numbers out. The view draws it; the tutor reads
 * it (`describe` in `format.ts`'s neighbor).
 */
import { samePoint, type Part, type Point } from "./format";

/** Something wrong with a circuit, said rather than solved: see the kinds above. */
export type Issue = {
  kind: "short" | "conflict" | "bypassed" | "open" | "loose";
  /** The ids of the parts it is about. */
  parts: string[];
  /** It, in words a student reads. */
  message: string;
};

/** What {@link solve} found: every meter's reading, and what is wrong. */
export type Solution = {
  /** Current through each part by id, in amps, flowing from its `from` end to its `to` end. Infinity across a short. */
  current: Map<string, number>;
  /** Voltage across each part by id: V(to) - V(from). */
  across: Map<string, number>;
  /** Voltage at each point (`"x,y"`) that a part touches. */
  voltage: Map<string, number>;
  /** Which node each point belongs to: the same number for points joined by wire. */
  node: Map<string, number>;
  issues: Issue[];
};

/** A point as the key of {@link Solution}'s maps: `"x,y"`. */
export const key = (point: Point) => `${point[0]},${point[1]}`;

/** Parts that join their two ends into one node. */
export const conducts = (part: Part) => part.kind === "wire" || part.kind === "ammeter" || (part.kind === "switch" && part.closed);
/** Parts with a resistance. */
export const resists = (part: Part) => part.kind === "resistor" || part.kind === "bulb";

/** Solve `a x = b` in place by Gaussian elimination with partial pivoting; undefined if singular. */
export const gauss = (a: number[][], b: number[]): number[] | undefined => {
  const n = b.length;
  for (let col = 0; col < n; col++) {
    let best = col;
    for (let row = col + 1; row < n; row++) if (Math.abs(a[row][col]) > Math.abs(a[best][col])) best = row;
    const scale = Math.max(1, ...a[best].map(Math.abs));
    if (Math.abs(a[best][col]) < 1e-12 * scale) return undefined;
    [a[col], a[best]] = [a[best], a[col]];
    [b[col], b[best]] = [b[best], b[col]];
    for (let row = col + 1; row < n; row++) {
      const factor = a[row][col] / a[col][col];
      if (factor === 0) continue;
      for (let k = col; k < n; k++) a[row][k] -= factor * a[col][k];
      b[row] -= factor * b[col];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row];
    for (let k = row + 1; k < n; k++) sum -= a[row][k] * x[k];
    x[row] = sum / a[row][row];
  }
  return x;
};

class DisjointSets {
  #parent = new Map<string, string>();
  find(at: string): string {
    let root = at;
    while (this.#parent.has(root) && this.#parent.get(root) !== root) root = this.#parent.get(root)!;
    if (!this.#parent.has(at)) this.#parent.set(at, at);
    // Shorten the path for next time.
    let step = at;
    while (step !== root) {
      const up = this.#parent.get(step)!;
      this.#parent.set(step, root);
      step = up;
    }
    return root;
  }
  join(a: string, b: string) {
    const [ra, rb] = [this.find(a), this.find(b)];
    if (ra === rb) return false;
    // The smaller name wins, so the result does not depend on the order
    // parts were joined in (`solve`'s `SameEitherWay` test).
    if (ra < rb) this.#parent.set(rb, ra);
    else this.#parent.set(ra, rb);
    return true;
  }
}

/** Tiny numbers from rounding are zero: a meter shows 0 A, not 3e-17 A. */
const clean = (value: number) => (Math.abs(value) < 1e-9 ? 0 : value);

/**
 * Solve a circuit for steady DC. Never throws: what cannot be solved is an
 * {@link Issue}. Node voltages are measured from the negative end of each
 * connected piece's first battery, as a meter clipped on there reads them.
 */
export const solve = (parts: Part[]): Solution => {
  const issues: Issue[] = [];
  const points = new Map<string, Point>();
  for (const part of parts) for (const end of [part.from, part.to]) points.set(key(end), end);

  // ── nodes: points joined by perfect conductors ─────────────────────────────
  const nodeSets = new DisjointSets();
  for (const name of points.keys()) nodeSets.find(name);
  for (const part of parts) if (conducts(part)) nodeSets.join(key(part.from), key(part.to));
  const roots = [...new Set([...points.keys()].map((name) => nodeSets.find(name)))].sort();
  const nodeOf = new Map(roots.map((root, n) => [root, n]));
  const node = new Map([...points.keys()].map((name) => [name, nodeOf.get(nodeSets.find(name))!]));
  const at = (point: Point) => node.get(key(point))!;

  // ── loose ends ────────────────────────────────────────────────────────────
  const endCounts = new Map<string, number>();
  for (const part of parts) for (const end of [part.from, part.to]) endCounts.set(key(end), (endCounts.get(key(end)) ?? 0) + 1);
  const loose = parts.filter((part) => part.kind !== "voltmeter" && [part.from, part.to].some((end) => endCounts.get(key(end)) === 1));
  if (loose.length > 0)
    issues.push({ kind: "loose", parts: loose.map((part) => part.id), message: "an end that connects to nothing" });

  const foldedParts = parts.filter((part) => samePoint(part.from, part.to));
  if (foldedParts.length > 0)
    issues.push({ kind: "loose", parts: foldedParts.map((part) => part.id), message: "both ends on one point: drag one end away" });

  // ── what goes into the nodal solve ────────────────────────────────────────
  const current = new Map<string, number>();
  const shortedBatteries = parts.filter((part) => part.kind === "battery" && at(part.from) === at(part.to) && part.value !== 0);
  if (shortedBatteries.length > 0)
    issues.push({
      kind: "short",
      parts: shortedBatteries.map((part) => part.id),
      message: "a short circuit: the battery's two ends are joined by wire alone, with nothing to limit the current",
    });
  for (const part of shortedBatteries) current.set(part.id, Infinity);
  const bypassedParts = parts.filter((part) => resists(part) && at(part.from) === at(part.to));
  if (bypassedParts.length > 0)
    issues.push({
      kind: "bypassed",
      parts: bypassedParts.map((part) => part.id),
      message: "bypassed: a wire joins its two ends, so the current goes round it instead",
    });

  // Batteries in a loop of batteries alone: the later of each such loop is left out.
  const sources = new DisjointSets();
  const batteries: Part[] = [];
  const conflictingBatteries: Part[] = [];
  for (const part of parts) {
    if (part.kind !== "battery" || at(part.from) === at(part.to)) continue;
    if (sources.join(String(at(part.from)), String(at(part.to)))) batteries.push(part);
    else conflictingBatteries.push(part);
  }
  if (conflictingBatteries.length > 0)
    issues.push({
      kind: "conflict",
      parts: conflictingBatteries.map((part) => part.id),
      message: "batteries joined directly side by side (or in a loop with nothing between them): there is no one answer, so this one is left out",
    });
  const resistors = parts.filter((part) => resists(part) && at(part.from) !== at(part.to));

  // ── ground: one node per connected piece ──────────────────────────────────
  const pieces = new DisjointSets();
  for (const part of [...resistors, ...batteries]) pieces.join(String(at(part.from)), String(at(part.to)));
  const groundedPieces = new Set<string>();
  const ground = new Set<number>();
  // The negative end of each piece's first battery; otherwise its lowest node.
  for (const part of batteries) {
    const piece = pieces.find(String(at(part.from)));
    if (!groundedPieces.has(piece)) {
      groundedPieces.add(piece);
      ground.add(at(part.from));
    }
  }
  for (let n = 0; n < roots.length; n++) {
    const piece = pieces.find(String(n));
    if (!groundedPieces.has(piece)) {
      groundedPieces.add(piece);
      ground.add(n);
    }
  }

  // ── modified nodal analysis ───────────────────────────────────────────────
  const unknownIndex = new Map<number, number>();
  for (let n = 0; n < roots.length; n++) if (!ground.has(n)) unknownIndex.set(n, unknownIndex.size);
  const size = unknownIndex.size + batteries.length;
  const a = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  const b = new Array<number>(size).fill(0);
  for (const part of resistors) {
    const g = 1 / part.value;
    const [i, j] = [unknownIndex.get(at(part.from)), unknownIndex.get(at(part.to))];
    if (i !== undefined) a[i][i] += g;
    if (j !== undefined) a[j][j] += g;
    if (i !== undefined && j !== undefined) {
      a[i][j] -= g;
      a[j][i] -= g;
    }
  }
  batteries.forEach((part, n) => {
    // V(to) - V(from) = volts; the battery's current (from -> to inside it) leaves at `to`.
    const row = unknownIndex.size + n;
    const [minus, plus] = [unknownIndex.get(at(part.from)), unknownIndex.get(at(part.to))];
    if (plus !== undefined) {
      a[row][plus] += 1;
      a[plus][row] -= 1;
    }
    if (minus !== undefined) {
      a[row][minus] -= 1;
      a[minus][row] += 1;
    }
    b[row] = part.value;
  });
  const x = size === 0 ? [] : gauss(a, b);
  const nodeVoltage = (n: number) => (x && unknownIndex.has(n) ? clean(x[unknownIndex.get(n)!]) : 0);
  if (size > 0 && x === undefined)
    issues.push({ kind: "conflict", parts: batteries.map((part) => part.id), message: "this circuit has no single answer" });

  for (const part of resistors) current.set(part.id, clean((nodeVoltage(at(part.from)) - nodeVoltage(at(part.to))) / part.value));
  batteries.forEach((part, n) => current.set(part.id, x ? clean(x[unknownIndex.size + n]) : 0));
  for (const part of [...bypassedParts, ...conflictingBatteries]) current.set(part.id, 0);
  for (const part of parts) if (!current.has(part.id) && !conducts(part)) current.set(part.id, 0);

  const open = batteries.filter((part) => current.get(part.id) === 0 && part.value !== 0);
  if (open.length > 0)
    issues.push({ kind: "open", parts: open.map((part) => part.id), message: "no complete loop through this battery, so no current flows" });

  // ── currents in wires: what each point's parts take in has to arrive by wire ──
  const demand = new Map<string, number>();
  const shortNodes = new Set(shortedBatteries.map((part) => at(part.from)));
  for (const part of parts) {
    if (conducts(part)) continue;
    const flow = current.get(part.id) ?? 0;
    if (!Number.isFinite(flow)) continue;
    demand.set(key(part.from), (demand.get(key(part.from)) ?? 0) + flow);
    demand.set(key(part.to), (demand.get(key(part.to)) ?? 0) - flow);
  }
  const byNode = new Map<number, Part[]>();
  for (const part of parts) if (conducts(part)) byNode.set(at(part.from), [...(byNode.get(at(part.from)) ?? []), part]);
  for (const [n, wires] of byNode) {
    if (shortNodes.has(n)) {
      for (const wire of wires) current.set(wire.id, Infinity);
      continue;
    }
    const names = [...new Set(wires.flatMap((wire) => [key(wire.from), key(wire.to)]))].sort();
    const index = new Map(names.slice(1).map((name, i) => [name, i]));
    const laplacian = Array.from({ length: index.size }, () => new Array<number>(index.size).fill(0));
    const rhs = names.slice(1).map((name) => -(demand.get(name) ?? 0));
    for (const wire of wires) {
      const [i, j] = [index.get(key(wire.from)), index.get(key(wire.to))];
      if (i !== undefined) laplacian[i][i] += 1;
      if (j !== undefined) laplacian[j][j] += 1;
      if (i !== undefined && j !== undefined) {
        laplacian[i][j] -= 1;
        laplacian[j][i] -= 1;
      }
    }
    const phi = index.size === 0 ? [] : gauss(laplacian, rhs);
    const potential = (name: string) => (phi && index.has(name) ? phi[index.get(name)!] : 0);
    for (const wire of wires) current.set(wire.id, clean(potential(key(wire.from)) - potential(key(wire.to))));
  }

  const voltage = new Map([...points.keys()].map((name) => [name, nodeVoltage(node.get(name)!)]));
  const across = new Map(parts.map((part) => [part.id, clean(nodeVoltage(at(part.to)) - nodeVoltage(at(part.from)))]));
  return { current, across, voltage, node, issues };
};

/** A bulb's power, in watts, and how brightly it glows from 0 to 1 (a 10 Ω bulb on 9 V is fully bright). */
export const glow = (part: Part, solution: Solution) => {
  const flow = solution.current.get(part.id) ?? 0;
  const watts = Number.isFinite(flow) ? flow * flow * part.value : 0;
  return { watts, brightness: Math.min(1, Math.sqrt(watts / 8.1)) };
};

/** Whether two points are the same place: re-exported for the view. */
export { samePoint };

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { CIRCUITS, measureBattery, solveBothWays } from "./format.harness";

declare namespace solve {
  /** the order parts are listed in changes nothing: the same nodes, the same currents */
  export type SameEitherWay = Table<
    typeof solveBothWays,
    [
      [args: [(typeof CIRCUITS)["series"]], expected: { sameNodes: true; sameCurrents: true }],
      [args: [(typeof CIRCUITS)["parallel"]], expected: { sameNodes: true; sameCurrents: true }],
      [args: [(typeof CIRCUITS)["meters"]], expected: { sameNodes: true; sameCurrents: true }],
      [args: [(typeof CIRCUITS)["meeting"]], expected: { sameNodes: true; sameCurrents: true }],
    ]
  >;

  /** voltages are measured from the first battery's negative end, so its positive end reads the battery's volts */
  export type GroundVoltages = Table<
    typeof measureBattery,
    [
      [args: [(typeof CIRCUITS)["ohm"]], expected: { negative: "0 V"; positive: "9 V" }],
      [args: [(typeof CIRCUITS)["meters"]], expected: { negative: "0 V"; positive: "12 V" }],
    ]
  >;
}
