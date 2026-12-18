/**
 * A circuit, `.circuit`: a breadboard of DC parts, what is in the file, and
 * how it is read.
 *
 *   {
 *     "title": "Two bulbs in series",
 *     "notes": "What changes when the second bulb goes in?",
 *     "parts": [
 *       {"id": "b1", "kind": "battery", "from": [1, 6], "to": [1, 2], "value": 9, "closed": true, "label": "", "by": ""},
 *       {"id": "w1", "kind": "wire", "from": [1, 2], "to": [6, 2], "value": 0, "closed": true, "label": "", "by": ""},
 *       {"id": "L1", "kind": "bulb", "from": [6, 2], "to": [6, 6], "value": 10, "closed": true, "label": "Left bulb", "by": ""}
 *     ]
 *   }
 *
 * Every part sits between two points of a grid, `from` and `to`, each
 * `[column, row]`. Parts are CONNECTED BY WHERE THEY ARE: two parts that end
 * on the same point are joined there, as on a real breadboard. Nothing in
 * the file refers to another part by id, so nothing can point at a part
 * somebody else just removed -- the most a concurrent removal can leave is a
 * wire with an end that goes nowhere, which the lab shows as exactly that.
 *
 * `value` is the battery's volts, or the resistor's or bulb's ohms; a
 * battery's `from` is its negative terminal and `to` its positive. `closed`
 * is a switch's state. Wires, closed switches and ammeters are perfect
 * conductors; open switches and voltmeters conduct nothing.
 *
 * The title, the notes and a part's label are TEXT: two people typing in one
 * merge character by character. Everything else -- where a part is, its
 * value, a switch -- one side wins: two people dragging one end leave one
 * of their two places, whole (a point is set as one `[column, row]`, never
 * a column from one and a row from the other). Parts are told apart by
 * `id`, so two people moving one at once leave one part.
 */
import type { Format, JsonDocument } from "../../json/document";
import { valueOf, type Json, type Segment } from "../../json/parse";

/** Every kind of part, in the order the parts tray offers them. */
export const KINDS = ["wire", "battery", "resistor", "bulb", "switch", "ammeter", "voltmeter"] as const;
/** What a part is. An unknown kind in a file reads as a wire. */
export type Kind = (typeof KINDS)[number];

/** The grid: points 0..COLUMNS-1 across, 0..ROWS-1 down. */
export const COLUMNS = 14;
/** See {@link COLUMNS}. */
export const ROWS = 9;

/** A point of the grid, `[column, row]`, whole numbers. Parts that end on one point are joined there. */
export type Point = [number, number];

/** One part on the breadboard, as {@link CIRCUIT} reads it from the file. */
export type Part = {
  /** Tells parts apart, so that two people moving one part at once leave one part. */
  id: string;
  kind: Kind;
  /** One end. A battery's negative terminal. */
  from: Point;
  /** The other end. A battery's positive terminal. */
  to: Point;
  /** Volts for a battery, ohms for a resistor or bulb; nothing for the rest. */
  value: number;
  /** A switch: closed conducts. */
  closed: boolean;
  /** What the person calls it. Text: typing in it merges character by character. */
  label: string;
  /** Who made it, when it was not the person: `tutor`. Empty otherwise. */
  by: string;
  /** Its place in the file's list -- what a path says. */
  at: number;
};

/** A `.circuit` file, as {@link CIRCUIT} reads it. The title and notes are text. */
export type Circuit = { title: string; notes: string; parts: Part[] };

/** A circuit as it is written: parts without their places in a list. */
export type WrittenCircuit = Omit<Circuit, "parts"> & { parts: Omit<Part, "at">[] };

/** A short random id for a new part. */
export const newId = () => Math.random().toString(36).slice(2, 8);

/** What each kind's `value` means, and what it may be. */
export const UNITS: Partial<Record<Kind, { unit: string; least: number; most: number; start: number; name: string }>> = {
  battery: { unit: "V", least: 0, most: 120, start: 9, name: "voltage" },
  resistor: { unit: "Ω", least: 0.1, most: 100_000, start: 10, name: "resistance" },
  bulb: { unit: "Ω", least: 0.1, most: 100_000, start: 10, name: "resistance" },
};

/** Each kind's name as a person reads it. */
export const NAMES: Record<Kind, string> = {
  wire: "Wire",
  battery: "Battery",
  resistor: "Resistor",
  bulb: "Bulb",
  switch: "Switch",
  ammeter: "Ammeter",
  voltmeter: "Voltmeter",
};

/** A new part from `from` to `to`: closed, unlabeled, its value its kind's starting one unless given. */
export const newPart = (kind: Kind, from: Point, to: Point, value?: number): Omit<Part, "at"> => ({
  id: newId(),
  kind,
  from,
  to,
  value: value ?? UNITS[kind]?.start ?? 0,
  closed: true,
  label: "",
  by: "",
});

/** What a new circuit starts as: one battery and one bulb, lit -- something working to change. */
export const starter = (): WrittenCircuit => ({
  title: "My circuit",
  notes: "",
  parts: [
    newPart("battery", [2, 6], [2, 2]),
    newPart("wire", [2, 2], [7, 2]),
    newPart("bulb", [7, 2], [7, 6]),
    newPart("wire", [7, 6], [2, 6]),
  ],
});

const text = (value: unknown) => (typeof value === "string" ? value : "");
const clamp = (value: unknown, least: number, most: number, otherwise: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(most, Math.max(least, value)) : otherwise;
const point = (value: unknown): Point | undefined =>
  Array.isArray(value) && value.length >= 2 && value.every((one) => typeof one === "number" && Number.isFinite(one))
    ? [Math.round(clamp(value[0], 0, COLUMNS - 1, 0)), Math.round(clamp(value[1], 0, ROWS - 1, 0))]
    : undefined;

/** Whether two points are the same point of the grid. */
export const samePoint = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1];

/**
 * The circuit's format, for {@link JsonDocument}: the title, the notes and a
 * part's label are text; parts are keyed by `id`; a new file is the
 * {@link starter} circuit; and `read` takes any JSON without throwing (see
 * the `Read` tests below).
 */
export const CIRCUIT = {
  policy: {
    text: (path: Segment[], kind) =>
      kind === "string" &&
      ((path.length === 1 && (path[0] === "title" || path[0] === "notes")) ||
        (path.length === 3 && path[0] === "parts" && path[2] === "label")),
  },
  keyedLists: [["parts"]],
  empty: starter as () => Circuit,
  read: (value: Json | undefined): Circuit => {
    const object = value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
    const seenIds = new Set<string>();
    const parts: Part[] = [];
    const list = Array.isArray(object.parts) ? object.parts : [];
    for (const [at, one] of list.entries()) {
      if (one === null || typeof one !== "object" || Array.isArray(one)) continue;
      const id = text(one.id);
      if (id === "" || seenIds.has(id)) continue;
      const from = point(one.from);
      const to = point(one.to);
      /*
       * A part with nowhere to be is not drawn: there is nothing to show of it.
       * One with both ends on ONE point is kept -- two people dragging its two
       * ends to the same place leave exactly that, and a part that vanished
       * could not be picked up again. The lab draws it as a dot and says so.
       */
      if (!from || !to) continue;
      seenIds.add(id);
      const kind = ((KINDS as readonly string[]).includes(text(one.kind)) ? one.kind : "wire") as Kind;
      const units = UNITS[kind];
      parts.push({
        id,
        kind,
        from,
        to,
        value: units ? clamp(one.value, units.least, units.most, units.start) : 0,
        closed: one.closed !== false,
        label: text(one.label),
        by: text(one.by),
        at,
      });
    }
    return { title: text(object.title), notes: text(object.notes), parts };
  },
} satisfies Format<Circuit>;

/** A number as a person reads a meter: three significant figures, no trailing noise. */
export const reading = (value: number, unit: string) => {
  if (!Number.isFinite(value)) return `∞ ${unit}`;
  const size = Math.abs(value);
  if (size !== 0 && size < 0.01) return `${(value * 1000).toPrecision(3).replace(/\.?0+$/, "")} m${unit}`;
  if (size >= 1000) return `${(value / 1000).toPrecision(3).replace(/\.?0+$/, "")} k${unit}`;
  const roundedValue = Number(value.toPrecision(3));
  return `${Object.is(roundedValue, -0) ? 0 : roundedValue} ${unit}`;
};

/**
 * Where a part is in the file's list NOW, found by its id in the text --
 * not by the place the circuit last read it at. While something elsewhere
 * in the file is broken the circuit reads as it last was, and the parts may
 * have moved since: a label typed into by an old place would go into
 * whichever part is there now. `otherwise` when the text does not say.
 */
export const placeOf = (doc: JsonDocument<Circuit>, id: string, otherwise?: number): number | undefined => {
  const list = doc.node(["parts"]);
  if (list?.kind !== "array") return otherwise;
  for (const child of list.children) {
    if (child.kind !== "object") continue;
    const idNode = child.children.find((one) => one.key?.name === "id");
    if (idNode?.kind !== "string" || valueOf(idNode) !== id) continue;
    const at = child.path.at(-1) as number;
    // While the list is broken two things can have one path: only a place that leads back to this part.
    return doc.node(["parts", at])?.offset === child.offset ? at : undefined;
  }
  return otherwise;
};

/**
 * A text field's value as the TEXT says it this moment -- even while
 * something elsewhere in the file is broken, when the circuit as a whole
 * reads as it last was. A field typed into is written as the difference
 * from the file, so a field showing what the file last said would type
 * away whatever somebody else wrote since.
 */
export const fieldNow = (doc: JsonDocument<Circuit>, path: Segment[], otherwise: string) => {
  const node = doc.node(path);
  return node?.kind === "string" ? (valueOf(node) as string) : otherwise;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { CIRCUITS, beginEmpty, describeStarter, everyPair, holdsUp, readMeters, solveLaid, together, tutorUndo } from "./format.harness";

declare namespace CircuitFile {
  /** the solver, against circuits worked by hand: every part's current, and what is wrong */
  export type Solutions = Table<
    typeof solveLaid,
    [
      /** Ohm's law: 9 V across 10 Ω is 0.9 A, the same all the way round */
      [args: [(typeof CIRCUITS)["ohm"]], expected: { amps: { bat: "0.9 A"; top: "0.9 A"; R: "0.9 A"; bottom: "0.9 A" }; issues: [] }],
      /** in series the resistances add: 0.3 A through both */
      [args: [(typeof CIRCUITS)["series"]], expected: { amps: { bat: "0.3 A"; top: "0.3 A"; R1: "0.3 A"; R2: "0.3 A"; bottom: "0.3 A" }; issues: [] }],
      /** in parallel each branch gets the whole 9 V; the battery gives the sum, and the wires carry it */
      [
        args: [(typeof CIRCUITS)["parallel"]],
        expected: { amps: { bat: "1.35 A"; top: "1.35 A"; R1: "0.9 A"; bottom: "1.35 A"; top2: "0.45 A"; R2: "0.45 A"; bottom2: "0.45 A" }; issues: [] },
      ],
      /** an open switch: nothing flows, and the battery says why */
      [args: [(typeof CIRCUITS)["open"]], expected: { amps: { bat: "0 A"; top: "0 A"; sw: "0 A"; L: "0 A"; bottom: "0 A" }; issues: ["open: bat"] }],
      /** a wire straight across the battery: a short circuit, and the bulb it bypasses is dark */
      [
        args: [(typeof CIRCUITS)["short"]],
        expected: { amps: { bat: "∞ A"; top: "∞ A"; L: "0 A"; bottom: "∞ A"; across: "∞ A" }; issues: ["short: bat", "bypassed: L"] },
      ],
      /** a wire across one of two bulbs in series: that one goes dark, the other takes all 9 V */
      [
        args: [(typeof CIRCUITS)["bypassed"]],
        expected: { amps: { bat: "0.9 A"; top: "0.9 A"; L1: "0.9 A"; L2: "0 A"; bottom: "0.9 A"; jump: "0.9 A" }; issues: ["bypassed: L2"] },
      ],
      /** an ammeter carries the current it reads; a voltmeter takes none */
      [args: [(typeof CIRCUITS)["meters"]], expected: { amps: { bat: "3 A"; top: "3 A"; A: "3 A"; R: "3 A"; V: "0 A"; bottom: "3 A" }; issues: [] }],
      /** batteries in series add: 12 V across 6 Ω */
      [args: [(typeof CIRCUITS)["stacked"]], expected: { amps: { b1: "2 A"; b2: "2 A"; top: "2 A"; R: "2 A"; bottom: "2 A" }; issues: [] }],
      /** two batteries side by side have no one answer: the second is left out, and said to be */
      [args: [(typeof CIRCUITS)["sideBySide"]], expected: { amps: { bat: "0.9 A"; top: "0.9 A"; R: "0.9 A"; bottom: "0.9 A"; b2: "0 A" }; issues: ["conflict: b2"] }],
    ]
  >;

  /** meters read what they should, and a bulb in series with another glows half as bright (a quarter of the power) */
  export type Meters = Expect<Invoke<typeof readMeters, []>, "=", { ammeter: "3 A"; voltmeter: "12 V"; glow: [1, 0.5] }>;

  /** an empty file begins as a lit bulb, every point on one line */
  export type Start = Expect<
    Invoke<typeof beginEmpty, []>,
    "=",
    { hasBegun: true; valid: true; kinds: "battery,wire,bulb,wire"; lit: true; pointsOnOneLine: true }
  >;

  /** what the tutor reads: the parts, the nodes they join, and what every one carries */
  export type Description = Expect<
    Invoke<typeof describeStarter, []>,
    "=",
    "Circuit: Bulb\nNotes: Why does it light?\n4 parts on a grid of points [column, row], in the file as parts[i]. Points joined by wire (or a closed switch, or an ammeter) are one NODE; node voltages are measured from a battery's negative end.\nNodes: A at 9 V: [1,2] [6,2]; B at 0 V: [1,6] [6,6]\n[0] battery (id b) 9 V, - end [1,6] (node B), + end [1,2] (node A): 0.9 A flowing [1,6] -> [1,2]\n[1] wire (id w), [1,2] (node A) to [6,2] (node A): 0.9 A flowing [1,2] -> [6,2]\n[2] bulb (id L, \"Lamp\") 10 Ω, [6,2] (node A) to [6,6] (node B): 0.9 A flowing [6,2] -> [6,6], 9 V across it, 8.1 W, glowing at 100%\n[3] switch (id s), [6,6] (node B) to [1,6] (node B): closed, 0.9 A flowing [6,6] -> [1,6]"
  >;

  /** two people at once, heard, and settled: the same circuit for both, valid, and this one */
  export type Together = Table<
    typeof together,
    [
      /** both dragging one end: one of the two places, whole */
      [
        args: [{ drag: "L"; end: "to"; to: [6, 7] }, { drag: "L"; end: "to"; to: [5, 6] }],
        expected: { same: true; valid: true; order: "b,w,L,s"; b: "battery 1,6-1,2 9"; w: "wire 1,2-6,2"; L: 'bulb 6,2-5,6 10 "Lamp"'; s: "switch 6,6-1,6" },
      ],
      /** removing beats changing: typing into a part somebody removes goes with it */
      [
        args: [{ remove: "L" }, { label: "L"; type: "Big "; at: 0 }],
        expected: { same: true; valid: true; order: "b,w,s"; b: "battery 1,6-1,2 9"; w: "wire 1,2-6,2"; s: "switch 6,6-1,6" },
      ],
      /** both typing in one label, quotes and all: both kept */
      [
        args: [{ label: "L"; type: "Big "; at: 0 }, { label: "L"; type: '"!"'; at: 4 }],
        expected: { same: true; valid: true; order: "b,w,L,s"; b: "battery 1,6-1,2 9"; w: "wire 1,2-6,2"; L: 'bulb 6,2-6,6 10 "Big Lamp"!""'; s: "switch 6,6-1,6" },
      ],
      /** both setting the battery: one of their voltages, never a mixture */
      [
        args: [{ value: "b"; to: 12 }, { value: "b"; to: 3 }],
        expected: { same: true; valid: true; order: "b,w,L,s"; b: "battery 1,6-1,2 3"; w: "wire 1,2-6,2"; L: 'bulb 6,2-6,6 10 "Lamp"'; s: "switch 6,6-1,6" },
      ],
      /** both flipping the switch: it is open, once */
      [
        args: [{ flip: "s" }, { flip: "s" }],
        expected: { same: true; valid: true; order: "b,w,L,s"; b: "battery 1,6-1,2 9"; w: "wire 1,2-6,2"; L: 'bulb 6,2-6,6 10 "Lamp"'; s: "switch 6,6-1,6 open" },
      ],
      /** the tutor relabeling a part while a person types in its label: both */
      [
        args: [{ tutor: [{ op: "set"; path: "parts[2].label"; value: "Lamp (tutor)" }] }, { label: "L"; type: "!"; at: 4 }],
        expected: { same: true; valid: true; order: "b,w,L,s"; b: "battery 1,6-1,2 9"; w: "wire 1,2-6,2"; L: 'bulb 6,2-6,6 10 "Lamp (tutor)!"'; s: "switch 6,6-1,6" },
      ],
      /** both adding a part: both are in */
      [
        args: [{ add: "resistor"; id: "n1"; from: [6, 2]; to: [10, 2] }, { add: "wire"; id: "n2"; from: [6, 6]; to: [10, 6] }],
        expected: {
          same: true;
          valid: true;
          order: "b,w,L,s,n1,n2";
          b: "battery 1,6-1,2 9";
          w: "wire 1,2-6,2";
          L: 'bulb 6,2-6,6 10 "Lamp"';
          s: "switch 6,6-1,6";
          n1: "resistor 6,2-10,2 10";
          n2: "wire 6,6-10,6";
        },
      ],
    ]
  >;

  /** the tutor's changes are its own: taken back, one press an edit, and the person's typing stays */
  export type TutorUndo = Expect<
    Invoke<typeof tutorUndo, []>,
    "=",
    { before: { can: true; ohms: 20; parts: 5 }; after: { can: false; ohms: 10; parts: 4; label: "Lamp!" } }
  >;

  /**
   * every pair of 20 things two people (or the tutor) can do at once --
   * adding, removing, dragging and shifting parts, values, the switch,
   * typing labels and notes, reordering, the tutor's edits, typing in the
   * file's text -- ends as one valid circuit
   */
  export type EveryPair = Expect<Invoke<typeof everyPair, []>, "=", { tried: 400; bad: [] }>;

  /**
   * two, three and five people doing anything for 30 rounds: nobody
   * diverges, the file stays a circuit, and every character typed is still
   * there unless somebody erased it or removed its part. (Five people
   * hearing each other half the time lose a few to the last-resort repair --
   * about 4 in 1,100 typed; that row allows them.)
   */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<
    { timeout: 60_000 },
    Table<
      typeof holdsUp,
      [
        [args: [seeds: 30, rounds: 30, hear: 0.95, most: 0, crowd: 2], expected: { diverged: 0; fewInvalid: true; unexplained: 0 }],
        [args: [seeds: 30, rounds: 30, hear: 0.5, most: 0, crowd: 3], expected: { diverged: 0; fewInvalid: true; unexplained: 0 }],
        [args: [seeds: 30, rounds: 30, hear: 0.5, most: 1, crowd: 5, lose: 10], expected: { diverged: 0; fewInvalid: true; unexplained: true }],
      ]
    >
  >;
}

declare namespace CIRCUIT {
  /** reading a file: a part that cannot be placed is left out, and everything else is brought into range */
  export type Read = Table<
    typeof CIRCUIT.read,
    [
      /** a part with an end missing is not drawn; one with both ends on one point is kept, to be picked up again */
      [
        args: [value: { parts: [{ id: "a"; kind: "wire"; from: [1, 1] }, { id: "b"; kind: "bulb"; from: [2, 2]; to: [2, 2] }] }],
        expected: { title: ""; notes: ""; parts: [{ id: "b"; kind: "bulb"; from: [2, 2]; to: [2, 2]; value: 10; closed: true; label: ""; by: ""; at: 1 }] },
      ],
      /** an unknown kind is a wire; points are rounded onto the grid; a value is held to its kind's range */
      [
        args: [
          value: {
            parts: [
              { id: "x"; kind: "capacitor"; from: [-3, 2.6]; to: [99, 99] },
              { id: "y"; kind: "battery"; from: [0, 0]; to: [0, 4]; value: 500; closed: false },
            ];
          },
        ],
        expected: {
          title: "";
          notes: "";
          parts: [
            { id: "x"; kind: "wire"; from: [0, 3]; to: [13, 8]; value: 0; closed: true; label: ""; by: ""; at: 0 },
            { id: "y"; kind: "battery"; from: [0, 0]; to: [0, 4]; value: 120; closed: false; label: ""; by: ""; at: 1 },
          ];
        },
      ],
      /** junk and a part with no id are skipped, the first copy of an id is the one read, and `at` is the place in the file's list */
      [
        args: [
          value: {
            title: "Lab";
            parts: [null, "x", { id: "a"; kind: "wire"; from: [1, 1]; to: [2, 1] }, { id: "a"; kind: "bulb"; from: [3, 3]; to: [4, 3] }, { kind: "wire"; from: [1, 1]; to: [2, 1] }];
          },
        ],
        expected: { title: "Lab"; notes: ""; parts: [{ id: "a"; kind: "wire"; from: [1, 1]; to: [2, 1]; value: 0; closed: true; label: ""; by: ""; at: 2 }] },
      ],
    ]
  >;
}
