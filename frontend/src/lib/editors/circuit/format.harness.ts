/** What `format.ts`'s tests call. Imported by `format.ts` as a type only. */
import * as Y from "yjs";

import { random } from "../../json/parse.harness";
import { JsonDocument, layout, type DocEdit } from "../../json/document";
import { valueOf, type Json } from "../../json/parse";
import { CIRCUIT, KINDS, fieldNow, placeOf, reading, type Circuit, type Kind, type Point, type WrittenCircuit } from "./format";
import { describe } from "./describe";
import { glow, solve } from "./solve";

// ── the solver, against circuits worked by hand ─────────────────────────────

type LaidPart = [id: string, kind: Kind, from: Point, to: Point, value?: number, closed?: boolean];
const circuitOf = (parts: LaidPart[]): Circuit =>
  CIRCUIT.read({
    title: "",
    notes: "",
    parts: parts.map(([id, kind, from, to, value = 0, closed = true]) => ({ id, kind, from, to, value, closed, label: "", by: "" })),
  } as unknown as Json);

/** A loop: battery up the left, wire across the top, `middle` down the right, wire back along the bottom. */
const loop = (volts: number, ...middle: LaidPart[]): LaidPart[] => [
  ["bat", "battery", [0, 6], [0, 0], volts],
  ["top", "wire", [0, 0], [6, 0]],
  ...middle,
  ["bottom", "wire", [6, 6], [0, 6]],
];

/** Each part's current (amps, 3 significant figures), and the circuit's problems by kind. */
export const solveLaid = (parts: LaidPart[]) => {
  const circuit = circuitOf(parts);
  const solution = solve(circuit.parts);
  return {
    amps: Object.fromEntries(circuit.parts.map((part) => [part.id, reading(solution.current.get(part.id) ?? 0, "A")])),
    issues: solution.issues.map((issue) => `${issue.kind}: ${issue.parts.join(",")}`),
  };
};

export const CIRCUITS = {
  /** I = V / R: 9 V across 10 Ω is 0.9 A, everywhere round the loop */
  ohm: loop(9, ["R", "resistor", [6, 0], [6, 6], 10]),
  /** in series the resistances add: 9 V / (10 + 20) Ω = 0.3 A through both */
  series: loop(9, ["R1", "resistor", [6, 0], [6, 3], 10], ["R2", "resistor", [6, 3], [6, 6], 20]),
  /** in parallel each gets the whole 9 V: 0.9 A and 0.45 A, and the battery gives the sum */
  parallel: [
    ...loop(9, ["R1", "resistor", [6, 0], [6, 6], 10]),
    ["top2", "wire", [6, 0], [9, 0]],
    ["R2", "resistor", [9, 0], [9, 6], 20],
    ["bottom2", "wire", [9, 6], [6, 6]],
  ] as LaidPart[],
  /** an open switch: nothing flows, and the battery says why */
  open: loop(9, ["sw", "switch", [6, 0], [6, 3], 0, false], ["L", "bulb", [6, 3], [6, 6], 10]),
  /** a wire straight across the battery: a short circuit */
  short: [...loop(9, ["L", "bulb", [6, 0], [6, 6], 10]), ["across", "wire", [0, 0], [0, 6]]] as LaidPart[],
  /** a wire across one of two bulbs: that bulb goes dark, the other gets all 9 V */
  bypassed: [
    ...loop(9, ["L1", "bulb", [6, 0], [6, 3], 10], ["L2", "bulb", [6, 3], [6, 6], 10]),
    ["jump", "wire", [6, 3], [6, 6]],
  ] as LaidPart[],
  /** an ammeter reads the current through it; a voltmeter takes none */
  meters: loop(12, ["A", "ammeter", [6, 0], [6, 2]], ["R", "resistor", [6, 2], [6, 6], 4], ["V", "voltmeter", [6, 6], [6, 2]]),
  /** two batteries in series add: 9 + 3 = 12 V across 6 Ω is 2 A */
  stacked: [
    ["b1", "battery", [0, 6], [0, 3], 9],
    ["b2", "battery", [0, 3], [0, 0], 3],
    ["top", "wire", [0, 0], [6, 0]],
    ["R", "resistor", [6, 0], [6, 6], 6],
    ["bottom", "wire", [6, 6], [0, 6]],
  ] as LaidPart[],
  /**
   * two wires meeting at one point, laid out so that a node named by
   * whichever point joined first would be numbered differently when the
   * parts are listed the other way round
   */
  meeting: [
    ["bat", "battery", [1, 8], [1, 1], 9],
    ["w1", "wire", [1, 1], [5, 5]],
    ["w2", "wire", [2, 2], [5, 5]],
    ["R", "resistor", [5, 5], [1, 8], 10],
  ] as LaidPart[],
  /** two batteries side by side: no one answer -- the second is left out */
  sideBySide: [...loop(9, ["R", "resistor", [6, 0], [6, 6], 10]), ["b2", "battery", [0, 6], [0, 0], 6]] as LaidPart[],
};

/**
 * One circuit solved with its parts listed forwards and backwards: whether
 * every point is in the same numbered node either way, and every part
 * carries the same current.
 */
export const solveBothWays = (parts: LaidPart[]) => {
  const circuit = circuitOf(parts);
  const forwards = solve(circuit.parts);
  const backwards = solve([...circuit.parts].reverse());
  const nodes = (solution: typeof forwards) => JSON.stringify([...solution.node].sort());
  const amps = (solution: typeof forwards) => circuit.parts.map((part) => reading(solution.current.get(part.id) ?? 0, "A"));
  return { sameNodes: nodes(forwards) === nodes(backwards), sameCurrents: JSON.stringify(amps(forwards)) === JSON.stringify(amps(backwards)) };
};

/** The voltage at each end of the first battery: what a meter clipped to its negative end reads. */
export const measureBattery = (parts: LaidPart[]) => {
  const circuit = circuitOf(parts);
  const solution = solve(circuit.parts);
  const battery = circuit.parts.find((part) => part.kind === "battery")!;
  const at = (point: Point) => reading(solution.voltage.get(`${point[0]},${point[1]}`) ?? NaN, "V");
  return { negative: at(battery.from), positive: at(battery.to) };
};

/** What a voltmeter and an ammeter read, and a bulb's glow, in a circuit. */
export const readMeters = () => {
  const circuit = circuitOf(CIRCUITS.meters);
  const solution = solve(circuit.parts);
  const bright = circuitOf(loop(9, ["L", "bulb", [6, 0], [6, 6], 10]));
  const dim = circuitOf(loop(9, ["L1", "bulb", [6, 0], [6, 3], 10], ["L2", "bulb", [6, 3], [6, 6], 10]));
  return {
    ammeter: reading(solution.current.get("A") ?? 0, "A"),
    voltmeter: reading(solution.across.get("V") ?? 0, "V"),
    /** one bulb alone, then each of two in series: a quarter of the power, half the glow */
    glow: [
      glow(bright.parts[2], solve(bright.parts)).brightness,
      glow(dim.parts[2], solve(dim.parts)).brightness,
    ],
  };
};

// ── the file, and people working in it ──────────────────────────────────────

/** A small circuit with ids that do not change, as a file holds it. */
export const BEGIN: WrittenCircuit = {
  title: "Bulb",
  notes: "Why does it light?",
  parts: [
    { id: "b", kind: "battery", from: [1, 6], to: [1, 2], value: 9, closed: true, label: "", by: "" },
    { id: "w", kind: "wire", from: [1, 2], to: [6, 2], value: 0, closed: true, label: "", by: "" },
    { id: "L", kind: "bulb", from: [6, 2], to: [6, 6], value: 10, closed: true, label: "Lamp", by: "" },
    { id: "s", kind: "switch", from: [6, 6], to: [1, 6], value: 0, closed: true, label: "", by: "" },
  ],
};
export const START = `${layout(BEGIN as unknown as Json)}\n`;

type Person = { doc: Y.Doc; text: Y.Text; circuit: JsonDocument<Circuit> };

const people = (count: number, initial = START): Person[] => {
  const docs: Y.Doc[] = [];
  for (let n = 1; n <= count; n++) {
    const doc = new Y.Doc();
    doc.clientID = n;
    docs.push(doc);
  }
  docs[0].getText("content").insert(0, initial);
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  return docs.map((doc) => ({
    doc,
    text: doc.getText("content"),
    // Settled when the test says (`flush`), as a frame would.
    circuit: new JsonDocument(doc.getText("content"), CIRCUIT, { schedule: () => {} }),
  }));
};

const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** Everybody hears everybody and settles, until nothing more happens. */
const settleAll = (all: Person[]) => {
  let hasRepaired = false;
  for (let round = 0; round < 8; round++) {
    for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
    const before = all.map((one) => one.text.toString()).join("\u0000");
    for (const one of all) one.circuit.flush();
    if (all.map((one) => one.text.toString()).join("\u0000") === before) {
      // Quiet: what the last resort waits for, once.
      if (hasRepaired) return;
      hasRepaired = true;
      for (const one of all) one.circuit.repair();
    }
  }
  for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
  for (const one of all) one.circuit.flush();
};

/**
 * The circuit as the person's view reads it this moment: straight from the
 * text when it reads cleanly, as the view's fields are kept in step; its
 * last good circuit otherwise.
 */
const now = (person: Person): Circuit => {
  const projection = person.circuit.projection;
  return projection.root !== undefined && projection.problems.length === 0 ? CIRCUIT.read(valueOf(projection.root)) : person.circuit.value;
};

type TextField = "title" | "notes";


/** Something a person does to a circuit. Parts are named by id, as the view keeps them. */
export type Act =
  | { add: Kind; id: string; from: Point; to: Point }
  | { remove: string }
  | { shift: string; by: Point }
  | { drag: string; end: "from" | "to"; to: Point }
  | { value: string; to: number }
  | { flip: string }
  | { label: string; type: string; at: number }
  | { erase: string; at: number }
  | { field: TextField; type: string; at: number }
  | { order: string; by: -1 | 1 }
  | { tutor: DocEdit[] }
  | { raw: string; at: string };

/**
 * What a soak keeps account of: who typed which character where, and what
 * explains a character that is not there at the end. Every character the
 * soak types is one nobody else types (a CJK letter of its own), so whether
 * it survived is a question with one answer.
 */
export type Ledger = {
  typed: Map<string, { part?: string; field: string }>;
  /** Taken out on purpose: erased by somebody who saw them, or in a part they removed. */
  erased: Set<string>;
  /** Parts somebody removed: what was typed into them goes with them (removing beats changing). */
  removed: Set<string>;
  /**
   * Typed into a part somebody moved in the list without having heard it
   * yet: a move is a removal and an insertion, so that typing went with the
   * old place -- by design.
   */
  moved: Set<string>;
  /** Every move of a part in the list: by whom, and their clock just after it. */
  moves: { part: string; client: number; clock: number }[];
};

/** Whether `doc` has heard everything `client` wrote up to `clock`. */
const hasHeard = (doc: Y.Doc, client: number, clock: number) => (Y.decodeStateVector(Y.encodeStateVector(doc)).get(client) ?? 0) >= clock;


const track = (ledger: Ledger | undefined, doc: Y.Doc, chars: string, where: { part?: string; field: string }) => {
  if (!ledger) return;
  for (const char of chars) {
    if (char.charCodeAt(0) < 0x4e00) continue;
    ledger.typed.set(char, where);
    // Typed into the old place of a part somebody has moved, unheard: it went with the old place.
    if (ledger.moves.some((move) => move.part === where.part && !hasHeard(doc, move.client, move.clock))) ledger.moved.add(char);
  }
};

/** Do `act` as the circuit's view would: a label typed a key at a time, a drag as a point set whole. */
export const perform = (person: Person, act: Act, ledger?: Ledger): boolean => {
  const { circuit: doc, text } = person;
  const part = (id: string) => {
    const one = now(person).parts.find((each) => each.id === id);
    const at = one && placeOf(doc, id);
    return one && at !== undefined ? { ...one, at } : undefined;
  };
  if ("add" in act) {
    const list = doc.node(["parts"]);
    const value = { id: act.id, kind: act.add, from: act.from, to: act.to, value: act.add === "battery" ? 6 : 10, closed: true, label: "", by: "" };
    return doc.edit([{ op: "insert", path: ["parts"], index: list?.children.length ?? 0, value }]).ok;
  }
  if ("remove" in act) {
    const one = part(act.remove);
    if (one === undefined) return false;
    ledger?.removed.add(one.id);
    return doc.edit([{ op: "remove", path: ["parts", one.at] }]).ok;
  }
  if ("shift" in act) {
    const one = part(act.shift);
    if (one === undefined) return false;
    const by = (point: Point): Point => [point[0] + act.by[0], point[1] + act.by[1]];
    return doc.edit([
      { op: "set", path: ["parts", one.at, "from"], value: by(one.from) },
      { op: "set", path: ["parts", one.at, "to"], value: by(one.to) },
    ]).ok;
  }
  if ("drag" in act) {
    const one = part(act.drag);
    return one !== undefined && doc.edit([{ op: "set", path: ["parts", one.at, act.end], value: act.to }]).ok;
  }
  if ("value" in act) {
    const one = part(act.value);
    return one !== undefined && doc.edit([{ op: "set", path: ["parts", one.at, "value"], value: act.to }]).ok;
  }
  if ("flip" in act) {
    const one = part(act.flip);
    return one !== undefined && doc.edit([{ op: "set", path: ["parts", one.at, "closed"], value: !one.closed }]).ok;
  }
  if ("label" in act || "field" in act) {
    let at = act.at;
    for (const char of act.type) {
      const one = "label" in act ? part(act.label) : undefined;
      if ("label" in act && one === undefined) return false;
      const path = one ? ["parts", one.at, "label"] : [(act as { field: TextField }).field];
      const was = fieldNow(doc, path, one ? one.label : now(person)[(act as { field: TextField }).field]);
      const where = Math.min(at, was.length);
      if (!doc.type(path, was.slice(0, where) + char + was.slice(where)).ok) return false;
      track(ledger, person.doc, char, one ? { part: one.id, field: "label" } : { field: (act as { field: TextField }).field });
      at = where + 1;
    }
    return true;
  }
  if ("erase" in act) {
    const one = part(act.erase);
    const label = one && fieldNow(doc, ["parts", one.at, "label"], one.label);
    if (one === undefined || !label) return false;
    const where = Math.min(act.at, label.length - 1);
    ledger?.erased.add(label[where]);
    return doc.type(["parts", one.at, "label"], label.slice(0, where) + label.slice(where + 1)).ok;
  }
  if ("order" in act) {
    const one = part(act.order);
    if (one === undefined) return false;
    if (ledger)
      for (const [char, where] of ledger.typed)
        if (where.part === one.id && !text.toString().includes(char)) ledger.moved.add(char);
    const ok = doc.edit([{ op: "move", path: ["parts"], from: one.at, to: one.at + act.by }]).ok;
    if (ok && ledger) ledger.moves.push({ part: one.id, client: person.doc.clientID, clock: Y.decodeStateVector(Y.encodeStateVector(person.doc)).get(person.doc.clientID) ?? 0 });
    return ok;
  }
  if ("tutor" in act) return doc.edit(act.tutor, "tutor").ok;
  // Typing into the file's text, as Monaco would: after the first occurrence of `at`, a key at a time.
  const offset = text.toString().indexOf(act.at);
  if (offset < 0) return false;
  for (let n = 0; n < act.raw.length; n++) text.insert(offset + act.at.length + n, act.raw[n]);
  return true;
};

/** Why a text is not a circuit this format writes, or undefined if it is. */
export const valid = (text: string): string | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return `does not parse: ${(error as Error).message}`;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "not an object";
  const object = value as Record<string, unknown>;
  if (typeof object.title !== "string" || typeof object.notes !== "string") return "no title or notes";
  if (!Array.isArray(object.parts)) return "no parts";
  const ids = new Set<string>();
  const isPoint = (point: unknown) => Array.isArray(point) && point.length === 2 && point.every((one) => Number.isInteger(one));
  for (const part of object.parts as Record<string, unknown>[]) {
    if (part === null || typeof part !== "object") return "a part is not an object";
    if (typeof part.id !== "string" || ids.has(part.id)) return `part id ${String(part.id)} missing or twice`;
    ids.add(part.id);
    if (!(KINDS as readonly string[]).includes(part.kind as string)) return `${part.id}: kind ${JSON.stringify(part.kind)}`;
    if (!isPoint(part.from) || !isPoint(part.to)) return `${part.id}: an end is not a point`;
    if (typeof part.value !== "number") return `${part.id}: value is not a number`;
    if (typeof part.closed !== "boolean") return `${part.id}: closed is not true or false`;
    if (typeof part.label !== "string" || typeof part.by !== "string") return `${part.id}: label or by is not text`;
  }
  return undefined;
};

/** A circuit, briefly: each part by id, where it is and what it is set to. */
const summary = (circuit: Circuit) =>
  Object.fromEntries([
    ["order", circuit.parts.map((one) => one.id).join(",")],
    ...circuit.parts.map((one) => [
      one.id,
      `${one.kind} ${one.from}-${one.to}${one.value ? ` ${one.value}` : ""}${one.closed ? "" : " open"}${one.label ? ` "${one.label}"` : ""}`,
    ]),
  ]);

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
    ...(why === undefined ? summary(now(all[0])) : {}),
  };
};

/** The tutor's changes are its own: taken back without the person's typing. */
export const tutorUndo = () => {
  const [one] = people(1);
  perform(one, { label: "L", type: "!", at: 4 });
  perform(one, {
    tutor: [
      { op: "set", path: "parts[2].value", value: 20 },
      { op: "insert", path: "parts", value: { id: "t1", kind: "resistor", from: [6, 2], to: [9, 2], value: 5, closed: true, label: "", by: "tutor" } },
    ],
  });
  const before = { can: one.circuit.canUndoTutor, ohms: now(one).parts[2].value, parts: now(one).parts.length };
  // One press takes back one of its edits: the part it added, then the value it set.
  one.circuit.undoTutor();
  one.circuit.undoTutor();
  return {
    before,
    after: { can: one.circuit.canUndoTutor, ohms: now(one).parts[2].value, parts: now(one).parts.length, label: now(one).parts[2].label },
  };
};

/** An empty file begins as the starter: a lit bulb, every part one line of the file. */
export const beginEmpty = () => {
  const [one] = people(1, "");
  const hasBegun = one.circuit.begin();
  one.circuit.flush();
  const text = one.text.toString();
  const circuit = one.circuit.value;
  const solution = solve(circuit.parts);
  const bulb = circuit.parts.find((part) => part.kind === "bulb")!;
  return {
    hasBegun,
    valid: valid(text) ?? true,
    kinds: circuit.parts.map((part) => part.kind).join(","),
    lit: glow(bulb, solution).brightness === 1,
    pointsOnOneLine: text.split("\n").filter((line) => line.includes('"from"')).every((line) => /"from": \[\d+, \d+\]/.test(line)),
  };
};

/** What the tutor reads of `BEGIN`. */
export const describeStarter = () => {
  const [one] = people(1);
  return describe(one.circuit.value);
};

/** The things people do, for every pair of them at once. */
const ACTS: Act[] = [
  { add: "resistor", id: "n1", from: [6, 2], to: [10, 2] },
  { add: "wire", id: "n2", from: [6, 6], to: [10, 6] },
  { remove: "L" },
  { remove: "w" },
  { shift: "L", by: [1, 0] },
  { drag: "L", end: "to", to: [6, 7] },
  { drag: "L", end: "to", to: [5, 6] },
  { value: "b", to: 12 },
  { value: "b", to: 3 },
  { value: "L", to: 20 },
  { flip: "s" },
  { label: "L", type: "Big ", at: 0 },
  { label: "L", type: '"!"', at: 4 },
  { erase: "L", at: 1 },
  { field: "notes", type: " I think", at: 18 },
  { order: "L", by: -1 },
  { tutor: [{ op: "set", path: "parts[2].label", value: "Lamp (tutor)" }] },
  { tutor: [{ op: "insert", path: "parts", value: { id: "t1", kind: "voltmeter", from: [6, 2], to: [6, 6], value: 0, closed: true, label: "", by: "tutor" } }] },
  { raw: "5", at: '"value": ' },
  { raw: "Q", at: '"title": "Bu' },
];

/** Every ordered pair of `ACTS` at once: those that did not end as one valid circuit. */
export const everyPair = () => {
  const bad: string[] = [];
  let tried = 0;
  for (const a of ACTS)
    for (const b of ACTS) {
      tried++;
      const result = together(a, b);
      if (!result.same || result.valid !== true)
        bad.push(`${JSON.stringify(a)} + ${JSON.stringify(b)}: ${result.same ? result.valid : "diverged"}`);
    }
  return { tried, bad };
};

/** A random act on whatever the circuit says now. Typed letters are each new, for the ledger. */
const randomAct = (person: Person, next: () => number, makeId: () => string, letter: () => string, reorder = false): Act => {
  const parts = now(person).parts;
  const point = (): Point => [Math.floor(next() * 12), Math.floor(next() * 8)];
  if (parts.length === 0 || next() < 0.06) {
    const from = point();
    return { add: (["wire", "resistor", "bulb", "battery", "switch"] as const)[Math.floor(next() * 5)], id: makeId(), from, to: [from[0] + 1 + Math.floor(next() * 3), from[1]] };
  }
  const part = parts[Math.floor(next() * parts.length)];
  const roll = next();
  if (roll < 0.3) {
    const typedText = [letter(), letter() + letter(), `"${letter()}"`, ` ${letter()}`][Math.floor(next() * 4)];
    return next() < 0.75
      ? { label: part.id, type: typedText, at: Math.floor(next() * (part.label.length + 1)) }
      : { field: next() < 0.5 ? "title" : "notes", type: typedText, at: Math.floor(next() * 6) };
  }
  if (roll < 0.36) return { erase: part.id, at: Math.floor(next() * Math.max(1, part.label.length)) };
  if (roll < 0.46) return { shift: part.id, by: [Math.floor(next() * 3) - 1, Math.floor(next() * 3) - 1] };
  if (roll < 0.58) return { drag: part.id, end: next() < 0.5 ? "from" : "to", to: point() };
  if (roll < 0.66) return { value: part.id, to: [1, 5, 9, 10, 20, 100][Math.floor(next() * 6)] };
  if (roll < 0.72) return { flip: part.id };
  if (roll < 0.78) return { remove: part.id };
  /*
   * Reordering the list is not something the lab does -- where a part is in
   * the list means nothing on a breadboard -- so only the tutor's own `move`
   * could; it is in `everyPair`. In a soak it costs typing by design (a move
   * is a removal and an insertion) and is reported apart: `soakReport(...,
   * true)`.
   */
  if (roll < 0.84) return reorder ? { order: part.id, by: next() < 0.5 ? -1 : 1 } : { flip: part.id };
  if (roll < 0.92) {
    // The tutor reads the file's text, as it is.
    const at = placeOf(person.circuit, part.id, part.at)!;
    return { tutor: [{ op: "set", path: `parts[${at}].label`, value: `${fieldNow(person.circuit, ["parts", at, "label"], part.label)} (tutor)` }] };
  }
  return { raw: String(1 + Math.floor(next() * 9)), at: '"value": ' };
};

/** How a soak session ended. */
type Ending = { seed: number; hasDiverged: boolean; why?: string; text: string };

/**
 * THE PROPERTY: `crowd` people working in one circuit for `rounds` rounds,
 * hearing each other at the rate `hear`, every client settling. At the end
 * everybody holds the same text, and it is a circuit. And what everybody
 * typed is still there -- unless somebody erased it or removed its part.
 */
export const soak = (seeds: number, rounds: number, hear: number, crowd: number, reorder = false) => {
  const endings: Ending[] = [];
  const account = { typed: 0, kept: 0, erased: 0, removed: 0, moved: 0, unexplained: 0, misplaced: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 7919);
    let nextId = 0;
    let letters = 0x4e00 + seed * 1000;
    const ledger: Ledger = { typed: new Map(), erased: new Set(), removed: new Set(), moved: new Set(), moves: [] };
    const all = people(crowd);
    for (let round = 0; round < rounds; round++) {
      for (const person of all) {
        if (next() < 0.3) continue;
        perform(person, randomAct(person, next, () => `p${seed}-${nextId++}`, () => String.fromCharCode(letters++), reorder), ledger);
      }
      for (const from of all)
        for (const to of all) {
          if (from === to || next() >= hear) continue;
          exchange(from.doc, to.doc);
          to.circuit.flush();
        }
    }
    settleAll(all);
    const texts = all.map((one) => one.text.toString());
    const why = valid(texts[0]);
    endings.push({ seed, hasDiverged: new Set(texts).size !== 1, why, text: texts[0] });
    // The account: only of sessions that ended as a circuit -- a broken ending is counted as that.
    if (why !== undefined) continue;
    const final = now(all[0]);
    const holds = (where: { part?: string; field: string }, char: string) =>
      where.part === undefined
        ? final[where.field as TextField].includes(char)
        : (final.parts.find((one) => one.id === where.part)?.label.includes(char) ?? false);
    for (const [char, where] of ledger.typed) {
      account.typed++;
      if (holds(where, char)) account.kept++;
      else if (ledger.erased.has(char)) account.erased++;
      else if (where.part !== undefined && ledger.removed.has(where.part)) account.removed++;
      else if (ledger.moved.has(char)) account.moved++;
      else if (texts[0].includes(char)) account.misplaced++;
      else account.unexplained++;
    }
  }
  return { endings, account };
};

/** How a soak ends: none diverged, no more than `most` sessions invalid, and nothing typed lost without a reason. */
export const holdsUp = (seeds: number, rounds: number, hear: number, most: number, crowd: number, lose?: number) => {
  const { endings, account } = soak(seeds, rounds, hear, crowd);
  const unexplained = account.unexplained + account.misplaced;
  return {
    diverged: endings.filter((one) => one.hasDiverged).length,
    fewInvalid: endings.filter((one) => one.why !== undefined).length <= most,
    /** How many characters went with no reason -- or, given `lose`, whether no more than that many. */
    unexplained: lose === undefined ? unexplained : unexplained <= lose,
  };
};

/** A soak's account, for looking at: its invalid endings and its ledger totals. */
export const soakReport = (seeds: number, rounds: number, hear: number, crowd: number, reorder = false) => {
  const { endings, account } = soak(seeds, rounds, hear, crowd, reorder);
  return {
    divergedSeeds: endings.filter((one) => one.hasDiverged).map((one) => one.seed),
    invalid: endings.filter((one) => one.why !== undefined).map((one) => `seed ${one.seed}: ${one.why}`),
    account,
  };
};

/**
 * For finding out where typing went: one soak session, watched step by
 * step, with the step at which each character nobody erased left EVERY
 * copy of the document -- what was being done, and the text around it before.
 */
export const traceLoss = (seed: number, rounds: number, hear: number, crowd: number, reorder = false) => {
  const next = random(seed * 7919);
  let nextId = 0;
  let letters = 0x4e00 + seed * 1000;
  const ledger: Ledger = { typed: new Map(), erased: new Set(), removed: new Set(), moved: new Set(), moves: [] };
  const all = people(crowd);
  const lossSteps = new Map<string, string>();
  const log: string[] = [];
  const mergeAll = () => {
    const doc = new Y.Doc();
    for (const one of all) Y.applyUpdate(doc, Y.encodeStateAsUpdate(one.doc));
    return doc.getText("content").toString();
  };
  let before = mergeAll();
  const check = (step: string) => {
    const after = mergeAll();
    for (const char of ledger.typed.keys())
      if (!lossSteps.has(char) && before.includes(char) && !after.includes(char)) {
        const at = before.indexOf(char);
        lossSteps.set(char, `${step}\n    before: ${JSON.stringify(before.slice(Math.max(0, at - 160), at + 60))}`);
      }
    before = after;
  };
  for (let round = 0; round < rounds; round++) {
    for (const [n, person] of all.entries()) {
      if (next() < 0.3) continue;
      const act = randomAct(person, next, () => `p${seed}-${nextId++}`, () => String.fromCharCode(letters++), reorder);
      const ok = perform(person, act, ledger);
      log.push(`round ${round}: ${n + 1} ${JSON.stringify(act)}${ok ? "" : " (refused)"}`);
      check(`round ${round}: ${n + 1} ${JSON.stringify(act)}`);
    }
    for (const from of all)
      for (const to of all) {
        if (from === to || next() >= hear) continue;
        exchange(from.doc, to.doc);
        to.circuit.flush();
        check(`round ${round}: ${to.doc.clientID} settles on hearing ${from.doc.clientID}`);
      }
  }
  settleAll(all);
  check("the end: everybody settles, and repairs");
  const final = now(all[0]);
  const out: string[] = [];
  for (const [char, where] of ledger.typed) {
    const kept = where.part === undefined ? final[where.field as TextField].includes(char) : (final.parts.find((one) => one.id === where.part)?.label.includes(char) ?? false);
    if (kept || ledger.erased.has(char) || (where.part && ledger.removed.has(where.part)) || ledger.moved.has(char)) continue;
    out.push(`${char} (${where.part ?? where.field}): ${lossSteps.get(char) ?? "still in the text, elsewhere"}`);
    if (where.part) out.push(...log.filter((line) => line.includes(`"${where.part}"`) || line.includes(char)).map((line) => `      ${line}`));
  }
  return out;
};

/**
 * Phases of things done at once: in each phase person n does `phase[n]`
 * (or nothing, for null), then everybody hears everybody and settles.
 * What it ends as.
 */
export const phases = (crowd: number, ...steps: (Act | null)[][]) => {
  const all = people(crowd);
  for (const step of steps) {
    step.forEach((act, n) => act && perform(all[n], act));
    settleAll(all);
  }
  const texts = all.map((one) => one.text.toString());
  const why = valid(texts[0]);
  return { same: new Set(texts).size === 1, valid: why ?? true, ...(why === undefined ? summary(now(all[0])) : { text: texts[0] }) };
};

/** Like `phases`, but the last phase's merged text before anybody settles, for looking at. */
export const mergeLastPhase = (crowd: number, ...steps: (Act | null)[][]) => {
  const all = people(crowd);
  steps.forEach((step, k) => {
    step.forEach((act, n) => act && perform(all[n], act));
    if (k < steps.length - 1) settleAll(all);
  });
  const mergedDoc = new Y.Doc();
  for (const one of all) Y.applyUpdate(mergedDoc, Y.encodeStateAsUpdate(one.doc));
  return [...all.map((one) => one.text.toString()), mergedDoc.getText("content").toString()];
};

/** `phases`, telling each client's text after every settling step of the last phase: for looking at. */
export const tracePhases = (crowd: number, ...steps: (Act | null)[][]) => {
  const all = people(crowd);
  const lines: string[] = [];
  steps.forEach((step, k) => {
    step.forEach((act, n) => act && perform(all[n], act));
    if (k < steps.length - 1) return settleAll(all);
    for (let round = 0; round < 4; round++) {
      for (const a of all) for (const b of all) if (a !== b) exchange(a.doc, b.doc);
      lines.push(`round ${round} heard: ${all.map((one) => one.text.toString().match(/"id": "n"[\s\S]*?"to": [^\n]*/)?.[0].replace(/\s+/g, " ")).join(" | ")}`);
      for (const one of all) one.circuit.flush();
      lines.push(`round ${round} settled: ${all.map((one) => one.text.toString().match(/"id": "n"[\s\S]*?"to": [^\n]*/)?.[0].replace(/\s+/g, " ")).join(" | ")}`);
    }
  });
  return lines;
};
