/** What `text-records.ts`'s tests call. Imported by `text-records.ts` as a type only. */
import * as Y from "yjs";

import { project } from "../../json/parse";
import { leaveHalfDone, type ByHand } from "../../json/people.harness";
import { parsesAs } from "./board-file";
import { byLines, scan, type Recordlike } from "./board-file";
import { TextRecords, type Change } from "./text-records";

type Shape = Recordlike & {
  x: number;
  y: number;
  type: string;
  props: Record<string, unknown>;
  meta: Record<string, unknown>;
};

const SCHEMA = { schemaVersion: 2, sequences: { "com.tldraw.shape": 4 } };

/**
 * A shape with its keys in the order tldraw writes them: `id` is NOT the
 * first. Settling once knew a whole record by its opening `{"id"`, which
 * these tests' shapes had and no real board's does.
 */
const geo = (id: string, x = 0, y = 0, color = "black"): Shape => ({
  x,
  y,
  meta: {},
  id: `shape:${id}`,
  type: "geo",
  props: { w: 100, h: 80, color, text: "" },
  typeName: "shape",
});

const STARTING_RECORDS = [
  { gridSize: 10, name: "", meta: {}, id: "document:document", typeName: "document" },
  { meta: {}, id: "page:page", name: "Page 1", index: "a1", typeName: "page" },
] as unknown as Shape[];

/** A board's text, in `clients` replicas -- the first one wrote it. */
const boards = (clients: number, shapes: Shape[] = [geo("a", 10, 20), geo("m", 30, 40), geo("z", 50, 60)]) => {
  const docs: Y.Doc[] = [];
  for (let n = 1; n <= clients; n++) {
    const doc = new Y.Doc();
    doc.clientID = n;
    docs.push(doc);
  }
  const first = new TextRecords<Shape>(docs[0].getText("content"));
  first.begin(SCHEMA, [...STARTING_RECORDS, ...shapes]);
  first.destroy();
  for (const doc of docs.slice(1)) Y.applyUpdate(doc, Y.encodeStateAsUpdate(docs[0]));
  return docs.map((doc) => {
    const changes: Change<Shape>[] = [];
    const records = new TextRecords<Shape>(doc.getText("content"));
    records.subscribe((change) => changes.push(change));
    return { doc, text: doc.getText("content"), records, changes };
  });
};

type Replica = ReturnType<typeof boards>[number];

const exchange = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));

/** Everybody hears everybody, and reads -- and settles -- until nothing more happens. */
const settle = (replicas: Replica[]) => {
  for (let round = 0; round < 6; round++) {
    for (const a of replicas) for (const b of replicas) if (a !== b) exchange(a.doc, b.doc);
    for (const one of replicas) one.records.flush();
  }
};

const recordsIn = (text: string) => (JSON.parse(text) as { records: Record<string, Shape> }).records;

const shapesIn = (text: Y.Text) =>
  Object.keys(recordsIn(text.toString()))
    .filter((id) => id.startsWith("shape:"))
    .map((id) => id.slice(6))
    .join(" ");

/** What one write put into the text: the characters removed and inserted. */
const delta = (before: string, after: string) => {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return { removedText: before.slice(start, before.length - tail), insertedText: after.slice(start, after.length - tail) };
};

/** A new board's text, and that another replica reads exactly its records. */
export const roundTrip = () => {
  const [a, b] = boards(2);
  const text = a.text.toString();
  return {
    lines: text.split("\n").length,
    sortedKeys: Object.keys(recordsIn(text)),
    readBack: b.records.all().length,
    scans: scan(text)?.clean ?? false,
  };
};

/** Moving a shape rewrites its two numbers and nothing else. */
export const dragIsTwoTokens = () => {
  const [a] = boards(1);
  const edits: string[] = [];
  a.text.observe((event) => {
    for (const op of event.delta) if (op.insert) edits.push(String(op.insert));
  });
  a.records.write((records) => records.put({ ...a.records.get("shape:m")!, x: 31.5, y: 40.25 }));
  return { insertions: edits, record: recordsIn(a.text.toString())["shape:m"].x };
};

/** A stroke being drawn appends its new point -- the rest of the stroke is not rewritten. */
export const strokeAppends = () => {
  const stroke: Shape = {
    ...geo("s"),
    type: "draw",
    props: { segments: [{ type: "free", points: [{ x: 0, y: 0, z: 0.5 }, { x: 1, y: 2, z: 0.5 }] }] },
  };
  const [a] = boards(1, [stroke]);
  const before = a.text.toString();
  const grownStroke = structuredClone(stroke);
  (grownStroke.props.segments as { points: unknown[] }[])[0].points.push({ x: 3, y: 4, z: 0.5 });
  a.records.write((records) => records.put(grownStroke));
  return delta(before, a.text.toString());
};

/**
 * Records added where they sort and removed with their commas, any number at
 * once: the file stays valid and sorted.
 */
export const addsAndRemoves = (add: string[], remove: string[]) => {
  const [a] = boards(1, ["c", "f", "k", "p"].map((id) => geo(id)));
  a.records.write((records) => {
    for (const id of add) records.put(geo(id));
    for (const id of remove) records.delete(`shape:${id}`);
  });
  const text = a.text.toString();
  return {
    shapes: Object.keys(recordsIn(text))
      .filter((id) => id.startsWith("shape:"))
      .map((id) => id.slice(6))
      .join(" "),
    clean: scan(text)?.clean ?? false,
  };
};

/** Somebody typing in the text: the board hears each record that changed, and only those. */
export const hearsTheText = () => {
  const [a, b] = boards(2);
  const text = b.text.toString();
  const at = text.indexOf('"color":"black"', text.indexOf('"shape:m":')) + '"color":"'.length;
  b.text.delete(at, "black".length);
  b.text.insert(at, "red");
  exchange(b.doc, a.doc);
  a.records.flush();
  return a.changes.map((change) => ({ putRecords: change.putRecords.map((one) => `${one.id} ${one.props.color}`), removedIds: change.removedIds }));
};

/**
 * Text that does not parse holds what it touches: the record is not changed,
 * nothing vanishes, writes to it are refused -- and fixing it lets go.
 */
export const holdsWhatIsBroken = () => {
  const [a] = boards(1);
  const text = a.text.toString();
  const record = text.indexOf('"shape:m":');
  const comma = text.indexOf(",", text.indexOf('"x":', record));
  a.text.delete(comma, 1); // "x":30 "y":40 -- that record no longer parses
  a.records.flush();
  const reading = a.records.reading;
  const refusedIds = a.records.write((records) => records.put({ ...geo("m"), x: 99 })).refusedIds;
  const stillThere = a.records.all().length;
  const brace = a.text.toString().lastIndexOf("}");
  a.text.insert(brace, "  oops"); // and now the list of records is broken too
  a.records.flush();
  const whenTheListBreaks = { status: a.records.reading.status, count: a.records.all().length, removals: a.changes.flatMap((one) => one.removedIds).length };
  a.text.delete(brace, "  oops".length);
  a.text.insert(comma, ",");
  a.records.flush();
  return {
    heldIds: reading.heldIds,
    line: reading.problems[0]?.line,
    refusedIds,
    stillThere,
    whenTheListBreaks,
    heldAfterFix: a.records.reading.heldIds.length,
  };
};

/** Two people move one shape at once: both end on the same place -- the higher client's. */
export const sameValueAtOnce = () => {
  const [a, b] = boards(2);
  a.records.write((records) => records.put({ ...a.records.get("shape:m")!, x: 111 }));
  b.records.write((records) => records.put({ ...b.records.get("shape:m")!, x: 222 }));
  settle([a, b]);
  return {
    same: a.text.toString() === b.text.toString(),
    x: [a.records.get("shape:m")!.x, b.records.get("shape:m")!.x],
    text: recordsIn(a.text.toString())["shape:m"].x,
  };
};

/** One person removes a shape while another moves it: it is gone for both, and the file is clean. */
export const removeWinsOverChange = () => {
  const [a, b] = boards(2);
  a.records.write((records) => records.delete("shape:m"));
  b.records.write((records) => records.put({ ...b.records.get("shape:m")!, x: 5, props: { ...b.records.get("shape:m")!.props, color: "red" } }));
  settle([a, b]);
  const text = a.text.toString();
  return {
    same: text === b.text.toString(),
    clean: scan(text)?.clean ?? false,
    shapes: [a.records.get("shape:m"), b.records.get("shape:m")].map((one) => one === undefined),
  };
};

/**
 * The comma between two shapes is gone, as when this host put back what a room
 * lost, in letters of its own, and the room had it after all. Whoever has the
 * board open mends it, `people` at once: one comma, every shape, and the next
 * shape drawn is there to stay.
 */
export const mendMissingCommas = (between: "on one line" | "on two lines", people: number) => {
  const replicas = boards(people);
  const [a] = replicas;
  for (const id of ["m", "z"]) {
    const text = a.text.toString();
    const key = text.indexOf(`"shape:${id}"`);
    const comma = text.lastIndexOf(",", key);
    a.text.delete(comma, between === "on one line" ? key - comma : 1);
  }
  settle(replicas);
  const { refusedIds } = replicas.at(-1)!.records.write((records) => records.put(geo("new")));
  settle(replicas);
  return {
    same: new Set(replicas.map((one) => one.text.toString())).size === 1,
    clean: scan(a.text.toString())?.clean ?? false,
    refusedIds,
    shapes: scan(a.text.toString())?.clean ? shapesIn(a.text) : "",
  };
};

/**
 * One shape twice, with nobody's change meeting anybody's: the copy everybody
 * sees, the last, is the one that stays, and the next shape drawn is there too.
 */
export const dropEarlierCopy = (people: number) => {
  const replicas = boards(people);
  const [a] = replicas;
  const line = a.text.toString().split("\n").find((one) => one.includes('"shape:m":'))!;
  a.text.insert(a.text.toString().indexOf(line), `${line.replace('"x":30', '"x":-7')}\n`);
  settle(replicas);
  const { refusedIds } = replicas.at(-1)!.records.write((records) => records.put(geo("new")));
  settle(replicas);
  return {
    same: new Set(replicas.map((one) => one.text.toString())).size === 1,
    clean: scan(a.text.toString())?.clean ?? false,
    refusedIds,
    shapes: shapesIn(a.text),
    x: replicas.map((one) => one.records.get("shape:m")!.x),
  };
};

/** Two people add different shapes into the same gap: both stay. */
export const bothAdds = () => {
  const [a, b] = boards(2);
  a.records.write((records) => records.put(geo("n1")));
  b.records.write((records) => records.put(geo("n2")));
  settle([a, b]);
  const text = a.text.toString();
  return { same: text === b.text.toString(), clean: scan(text)?.clean ?? false, count: [a.records.size, b.records.size] };
};

/**
 * One person removes two shapes while a second moves the later one and a
 * third adds one between them: what is left of the move lands against the
 * new shape, and goes without taking it.
 */
export const addedBesideLeftovers = () => {
  const [a, b, c] = boards(3);
  a.records.write((records) => {
    records.delete("shape:m");
    records.delete("shape:z");
  });
  b.records.write((records) => records.put({ ...b.records.get("shape:z")!, x: 517, y: 70 }));
  c.records.write((records) => records.put(geo("m2")));
  settle([a, b, c]);
  return shapesIn(a.text);
};

/**
 * Two people drag shape `a` at once, seeing each other's steps, which leaves
 * the characters of the one that stayed between deleted ones. Later one of
 * them drags the shape after it while the other removes that, so the board
 * does not read until what is left of the drag is cleared up. What is on the
 * board then, and whether `a` is where it was.
 */
export const draggedThenNeighborRemoved = (loser: 0 | 1) => {
  const all = boards(2);
  const move = (one: Replica, id: string, x: number) => one.records.write((records) => records.put({ ...one.records.get(id)!, x }));
  for (const step of [1, 2]) {
    move(all[loser], "shape:a", step * 22.8);
    move(all[1 - loser], "shape:a", step * 37.6);
    exchange(all[0].doc, all[1].doc);
    exchange(all[1].doc, all[0].doc);
  }
  settle(all);
  const { x } = all[0].records.get("shape:a")!;
  move(all[0], "shape:m", 33.3);
  all[1].records.write((records) => records.delete("shape:m"));
  settle(all);
  if (!scan(all[0].text.toString())?.clean) return "the board does not read";
  return { shapes: shapesIn(all[0].text), isWhereItWas: all[0].records.get("shape:a")!.x === x };
};

/** What one person begins in the text beside a board, and leaves. */
const HALF_DONE = {
  "a number to type again": [{ find: '"x":30', skip: 4, remove: 2 }],
  "an id to type again": [{ find: '"id":"shape:m"', skip: 5, remove: 9 }],
  "a new shape": [{ find: '"shape:m":', type: '"shape:b": {"x": 5, "y": 6, "id": "shape:b", "type": "ge' }],
} satisfies Record<string, ByHand[]>;

/** That, `minutes` after two people typed in one label of another shape at once: what isn't as they left it (`leaveHalfDone`). */
export const halfDone = (what: keyof typeof HALF_DONE, minutes: number) => {
  const label = geo("a");
  label.props.text = "some words";
  const [{ text }] = boards(1, [label, geo("m", 30, 40), geo("z", 50, 60)]);
  return leaveHalfDone(text.toString(), "words", minutes, HALF_DONE[what], (shared) => ({ records: new TextRecords<Shape>(shared, { schedule: () => {} }) }), (one) => one.records);
};

/** A shape added and then moved, while both its neighbors are removed: it stays, where it was moved to. */
export const addedAndMovedBetweenRemoved = () => {
  const [a, b] = boards(2);
  b.records.write((records) => records.put(geo("m2")));
  b.records.write((records) => records.put({ ...b.records.get("shape:m2")!, x: 517, y: 70 }));
  a.records.write((records) => {
    records.delete("shape:m");
    records.delete("shape:z");
  });
  settle([a, b]);
  return { shapes: shapesIn(a.text), x: b.records.get("shape:m2")?.x };
};

/** Two people open a new, empty board at the same moment: one board, not two glued together. */
export const startTwice = () => {
  const docs = [1, 2].map((client) => {
    const doc = new Y.Doc();
    doc.clientID = client;
    return doc;
  });
  const replicas = docs.map((doc, n) => {
    const records = new TextRecords<Shape>(doc.getText("content"));
    records.begin(SCHEMA, [...STARTING_RECORDS, geo(`first-${n}`)]);
    return { doc, text: doc.getText("content"), records, changes: [] };
  });
  settle(replicas);
  const text = docs[0].getText("content").toString();
  return {
    same: text === docs[1].getText("content").toString(),
    clean: scan(text)?.clean ?? false,
    shapes: Object.keys(recordsIn(text)).filter((id) => id.startsWith("shape:")),
  };
};

/** A seeded random: the same trial every run. */
const random = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};

/**
 * Many rounds of several people doing anything at once -- move, recolor,
 * add, remove, draw -- then hearing each other. Every replica must end on
 * the same text, the text must be a clean board that holds every shape nobody
 * removed, a shape only one person ever touched must be as they left it, and
 * each replica's records must be exactly what the text says.
 */
export const convergesUnderLoad = (
  people: number,
  rounds: number,
  seed: number,
) => {
  const replicas = boards(people, ["b", "d", "h", "q", "t"].map((id, n) => geo(id, n * 10, n * 10)));
  const roll = random(seed);
  let madeCount = 0;
  const failures: string[] = [];
  const removed = new Set<string>();
  /** Who touched each shape, and as what the last of them left it. */
  const touched = new Map<string, { by: Set<number>; as: Shape }>();
  for (let round = 0; round < rounds; round++) {
    for (const one of replicas) {
      const ids = one.records.all().filter((record) => record.typeName === "shape").map((record) => record.id);
      const pick = ids[Math.floor(roll() * ids.length)];
      const choice = roll();
      one.records.write((writer) => {
        const records = {
          delete: writer.delete,
          put: (shape: Shape) => {
            touched.set(shape.id, { by: (touched.get(shape.id)?.by ?? new Set()).add(one.doc.clientID), as: shape });
            writer.put(shape);
          },
        };
        if (pick === undefined || choice < 0.15) records.put(geo(`new${madeCount++}`, madeCount, madeCount));
        else if (choice < 0.3) {
          records.delete(pick);
          removed.add(pick);
        }
        else if (choice < 0.7) records.put({ ...one.records.get(pick)!, x: Math.round(roll() * 500), y: Math.round(roll() * 500) });
        else if (choice < 0.8)
          records.put({ ...one.records.get(pick)!, props: { ...one.records.get(pick)!.props, color: ["red", "blue", "green"][Math.floor(roll() * 3)] } });
        else if (choice < 0.87) records.put({ ...one.records.get(pick)!, meta: { note: `n${Math.floor(roll() * 9)}` } });
        else if (choice < 0.94) {
          // A pen stroke: started, or a point added to it -- an array that grows.
          const shape = one.records.get(pick)!;
          const points = ((shape.props.points as unknown[]) ?? []).concat([{ x: Math.round(roll() * 99), y: Math.round(roll() * 99), z: 0.5 }]);
          records.put({ ...shape, props: { ...shape.props, points } });
        } else {
          // A label being typed: one more character on a string.
          const shape = one.records.get(pick)!;
          records.put({ ...shape, props: { ...shape.props, text: `${shape.props.text ?? ""}${"abc"[Math.floor(roll() * 3)]}` } });
        }
      });
    }
    // Sometimes everybody hears everybody before the next round, sometimes only some do.
    if (roll() < 0.5) {
      settle(replicas);
    } else {
      const [from, to] = [replicas[Math.floor(roll() * people)], replicas[Math.floor(roll() * people)]];
      if (from !== to) exchange(from.doc, to.doc);
      to.records.flush();
    }
  }
  settle(replicas);
  const text = replicas[0].text.toString();
  if (!replicas.every((one) => one.text.toString() === text)) failures.push("diverged");
  let parses = true;
  try {
    JSON.parse(text);
  } catch {
    parses = false;
  }
  if (!scan(text)?.clean || !parses) {
    const problem = project(text, "json").problems[0];
    const at = problem?.offset ?? 0;
    failures.push(`not clean: ${problem?.message} at ${JSON.stringify(text.slice(Math.max(0, at - 150), at + 60))}`);
  }
  else {
    const kept = recordsIn(text);
    const made = [...["b", "d", "h", "q", "t"], ...Array.from({ length: madeCount }, (_, n) => `new${n}`)].map((id) => `shape:${id}`);
    const lost = made.filter((id) => !removed.has(id) && !(id in kept));
    if (lost.length > 0) failures.push(`nobody removed ${lost.join(", ")}`);
    for (const [id, { by, as }] of touched)
      if (by.size === 1 && !removed.has(id) && id in kept && JSON.stringify(kept[id]) !== JSON.stringify(as))
        failures.push(`only client ${[...by][0]} touched ${id}, and it is ${JSON.stringify(kept[id])}, not ${JSON.stringify(as)}`);
    const textJson = JSON.stringify(Object.values(recordsIn(text)).sort((x, y) => (x.id < y.id ? -1 : 1)));
    for (const one of replicas) {
      const heldJson = JSON.stringify(one.records.all().sort((x, y) => (x.id < y.id ? -1 : 1)));
      if (heldJson !== textJson) failures.push(`client ${one.doc.clientID} holds other records than the text says`);
    }
  }
  return failures;
};

/**
 * A class drawing on one board, each of them away now and then for up to
 * forty rounds -- a laptop shut, a train -- and adding shapes, typing their
 * labels, moving and removing all the while. Answers how many shapes were
 * made, and which of them nobody removed and the board no longer has.
 *
 * What `convergesUnderLoad` is too short to show: what one person did while
 * away is one long run of shapes, each typed against the one before it. A
 * settlement that takes a run takes all of them.
 */
export const comingBack = (people: number, rounds: number, seed: number) => {
  const replicas = boards(people, []);
  const away = replicas.map(() => 0);
  const roll = random(seed);
  const upTo = (n: number) => Math.floor(roll() * n);
  const made = new Set<string>();
  const removed = new Set<string>();
  const hear = () => {
    for (let round = 0; round < 2; round++) {
      replicas.forEach((a, m) => replicas.forEach((b, n) => m !== n && !away[m] && !away[n] && exchange(a.doc, b.doc)));
      for (const one of replicas) one.records.flush();
    }
  };
  const change = (one: Replica, id: string, to: (now: Shape) => Shape) => {
    const now = one.records.get(id);
    if (now) one.records.write((writer) => writer.put(to(now)));
  };
  for (let round = 0; round < rounds; round++) {
    replicas.forEach((one, n) => {
      if (away[n] > 0) away[n]--;
      else if (roll() < 0.04) away[n] = 5 + upTo(40);
      const shapes = one.records.all().filter((record) => record.typeName === "shape");
      const choice = roll();
      if (choice < 0.45 || shapes.length < 3)
        for (let left = 1 + upTo(4); left > 0; left--) {
          const shape = labeled(`${"abcdef"[n]}${made.size}`, "");
          one.records.write((writer) => writer.put(shape));
          for (const label of ["l", "lab", "label"]) {
            change(one, shape.id, (now) => withLabel(now, label));
            if (roll() < 0.1) hear();
          }
          made.add(shape.id);
        }
      else if (choice < 0.8) {
        const { id } = shapes[upTo(shapes.length)];
        for (let step = 0; step < 3; step++) change(one, id, (now) => ({ ...now, x: now.x + upTo(18) - 9, y: now.y + upTo(18) - 9 }));
      } else {
        const { id } = shapes[upTo(shapes.length)];
        one.records.write((writer) => writer.delete(id));
        removed.add(id);
      }
    });
    if (roll() < 0.8) hear();
  }
  away.fill(0);
  settle(replicas);
  const text = replicas[0].text.toString();
  const kept = scan(text)?.clean ? recordsIn(text) : {};
  return {
    made: made.size,
    lost: [...made].filter((id) => !removed.has(id) && !(id in kept)),
    same: replicas.every((one) => one.text.toString() === text),
  };
};

/** Some seeded classes of `comingBack`: whether enough was drawn to say, and whatever went wrong. */
export const comingBackSoak = (seeds: number, people: number) => {
  let made = 0;
  const failures: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const one = comingBack(people, 50, seed);
    made += one.made;
    if (!one.same) failures.push(`${seed}: diverged`);
    if (one.lost.length > 0) failures.push(`${seed}: lost ${one.lost.length} of ${one.made}`);
  }
  return { drewEnough: made > 100 * seeds, failures };
};

/**
 * Every pair of things two people can do to a board at the same moment --
 * remove, move, recolor, annotate, add -- aimed at the same record and at
 * its neighbors. Answers the pairs that did not end on one clean board.
 */
export const everyPair = () => {
  type Act = (records: TextRecords<Shape>, id: string) => void;
  const acts: [string, Act][] = [
    ["remove", (records, id) => records.write((writer) => writer.delete(id))],
    ["move", (records, id) => records.write((writer) => writer.put({ ...records.get(id)!, x: 777, y: 888 }))],
    ["recolor", (records, id) => records.write((writer) => writer.put({ ...records.get(id)!, props: { ...records.get(id)!.props, color: "red" } }))],
    ["annotate", (records, id) => records.write((writer) => writer.put({ ...records.get(id)!, meta: { note: "n1" } }))],
    ["add", (records, id) => records.write((writer) => writer.put(geo(`${id.slice(6)}2`)))],
  ];
  const targets = ["shape:b", "shape:d", "shape:h"];
  const bad: string[] = [];
  let tried = 0;
  for (const [nameA, a] of acts)
    for (const [nameB, b] of acts)
      for (const targetA of targets)
        for (const targetB of targets) {
          const [one, two] = boards(2, ["b", "d", "h"].map((id, n) => geo(id, n, n)));
          a(one.records, targetA);
          b(two.records, targetB);
          settle([one, two]);
          tried++;
          const text = one.text.toString();
          if (text !== two.text.toString() || !scan(text)?.clean)
            bad.push(`${nameA} ${targetA} | ${nameB} ${targetB}`);
        }
  return { tried, bad };
};

/**
 * Two people set one key at once while a third, who saw the first, changes
 * that first value: the first loses, and the third's change to it goes with
 * it rather than standing on its own (`deleteBuiltOn`).
 */
export const threeOnOneValue = () => {
  const [a, b, c] = boards(3);
  a.records.write((records) => records.put({ ...a.records.get("shape:m")!, meta: { note: "from a" } }));
  exchange(a.doc, c.doc);
  c.records.flush();
  b.records.write((records) => records.put({ ...b.records.get("shape:m")!, meta: { note: "from b" } }));
  c.records.write((records) => records.put({ ...c.records.get("shape:m")!, meta: { note: "c changed a's" } }));
  settle([a, b, c]);
  const text = a.text.toString();
  return {
    same: [b, c].every((one) => one.text.toString() === text),
    clean: scan(text)?.clean ?? false,
    meta: recordsIn(text)["shape:m"].meta,
  };
};

/** A record somebody laid out by hand keeps its layout: only the token that changed is touched. */
export const keepsHandFormatting = () => {
  const [a] = boards(1);
  const text = a.text.toString();
  const start = text.indexOf('{', text.indexOf('"shape:m": ') + 1);
  const stop = text.indexOf(',\n', start);
  const pretty = JSON.stringify(JSON.parse(text.slice(start, stop)), null, 2).split("\n").join("\n    ");
  a.text.delete(start, stop - start);
  a.text.insert(start, pretty);
  a.records.flush();
  const before = a.text.toString();
  a.records.write((records) => records.put({ ...a.records.get("shape:m")!, x: 31 }));
  const after = a.text.toString();
  return { stillPretty: after.includes('\n      "x": 31,\n'), onlyTheNumber: after.replace('"x": 31', '"x": 30') === before };
};

/** Many seeded trials of `convergesUnderLoad`, answering the ones that failed. */
export const soak = (seeds: number, rounds: number) => {
  const failedSeeds: number[] = [];
  for (let seed = 1; seed <= seeds; seed++) if (convergesUnderLoad(2 + (seed % 5), rounds, seed).length > 0) failedSeeds.push(seed);
  return failedSeeds;
};

/** A shape with a label, as tldraw keeps one: rich text whose leaves are `{"type": "text", "text": ...}`. */
const labeled = (id: string, label: string): Shape => ({
  ...geo(id),
  props: {
    w: 100,
    h: 80,
    color: "black",
    richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: label }] }] },
  },
});
const labelOf = (shape: Shape | undefined) =>
  ((shape?.props.richText as { content: { content: { text: string }[] }[] }).content[0].content[0].text);
const withLabel = (shape: Shape, label: string): Shape => ({
  ...shape,
  props: {
    ...shape.props,
    richText: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: label }] }] },
  },
});

/**
 * Two people typing into one label at once, a keystroke at a time as tldraw
 * writes it, while a third recolors the shape twice over with a fourth:
 * the label keeps both people's typing (text, merged), and the color is
 * one of the two (atomic, one wins).
 */
export const labelsMerge = () => {
  const [a, b, c, d] = boards(4, [labeled("t", "hello")]);
  const typeInto = (one: Replica, at: number, text: string) => {
    for (const char of text) {
      const now = labelOf(one.records.get("shape:t"));
      const shape = one.records.get("shape:t")!;
      one.records.write((writer) => writer.put(withLabel(shape, now.slice(0, at) + char + now.slice(at))));
      at++;
    }
  };
  const before = a.text.toString();
  typeInto(a, 5, " world");
  const typedDelta = delta(before, a.text.toString());
  typeInto(b, 0, "oh ");
  const recolor = (one: Replica, color: string) =>
    one.records.write((writer) => {
      const shape = one.records.get("shape:t")!;
      writer.put({ ...shape, props: { ...shape.props, color } });
    });
  recolor(c, "red");
  recolor(d, "blue");
  settle([a, b, c, d]);
  const texts = [a, b, c, d].map((one) => one.text.toString());
  const shape = recordsIn(texts[0])["shape:t"];
  return {
    same: new Set(texts).size === 1,
    // Each keystroke is the character alone -- what lets two people's merge.
    keystroke: typedDelta.insertedText,
    label: labelOf(shape),
    color: shape.props.color,
    boardLabel: labelOf(a.records.get("shape:t")),
  };
};

/**
 * Edits of JSON text that a plain diff would start or end inside an escape:
 * `a"b` to `a\b` (the backslash of `\"` kept, its quote replaced), and a
 * quote typed after a quote.
 */
export const escapes = async () => {
  const { jsonTextEdit } = await import("../../json/compile");
  const apply = (text: string, edit: { offset: number; length: number; content: string }) =>
    text.slice(0, edit.offset) + edit.content + text.slice(edit.offset + edit.length);
  return [
    [JSON.stringify('a"b'), JSON.stringify("a\\b")],
    [JSON.stringify('say "hi'), JSON.stringify('say "hi"')],
    [JSON.stringify("x\ny"), JSON.stringify("x\n\ny")],
    [JSON.stringify("é"), JSON.stringify("éé")],
  ].map(([before, after]) => {
    const edit = jsonTextEdit(0, before, after);
    return { edit, whole: apply(before, edit) === after };
  });
};

// ── math tools: worked steps and number lines, by a group ────────────────────

import { addStep, moveStep, readSteps, removeStep as withoutStep, stepsAfter, stepsJson, setStepText } from "./steps";
import { changeItem, intervalsJson, pointsJson, readLine, withItem, withoutItem } from "./numberline";

const stepsShape = (id: string, lines: [string, string][]): Shape => ({
  ...geo(id),
  type: "steps",
  props: { w: 360, h: 200, color: "black", steps: stepsJson(lines.map(([text, why], n) => ({ id: `s${n + 1}`, text, why }))) },
});

const lineShape = (id: string): Shape => ({
  ...geo(id),
  type: "numberline",
  props: {
    w: 480,
    h: 120,
    min: -5,
    max: 5,
    step: 1,
    variable: "x",
    points: pointsJson([{ id: "p1", x: 3, open: true, label: "edge" }]),
    intervals: intervalsJson([{ id: "i1", from: -2, to: null, fromOpen: false, toOpen: true }]),
  },
});

const DERIVATION: [string, string][] = [
  ["2x + 3 = 7", ""],
  ["2x = 4", "subtract 3"],
  ["x = 2", "divide by 2"],
];

/** A change to one shape's props, written as the shape's own UI writes it. */
const change = (one: Replica, id: string, props: (now: Record<string, unknown>) => Record<string, unknown>) => {
  const shape = one.records.get(id);
  if (!shape) return false;
  one.records.write((writer) => writer.put({ ...shape, props: { ...shape.props, ...props(shape.props) } }));
  return true;
};

/** Typing into a step's line (or reason) a keystroke at a time, as the shape's input writes it. */
const typeStep = (one: Replica, id: string, step: string, field: "text" | "why", at: number, typedText: string) => {
  for (const char of typedText) {
    const now = readSteps(one.records.get(id)?.props.steps).find((s) => s.id === step);
    if (!now) return;
    const was = now[field];
    const where = Math.min(at, was.length);
    change(one, id, (props) => ({ steps: setStepText(props.steps, step, field, was.slice(0, where) + char + was.slice(where)) }));
    at = where + 1;
  }
};

const stepsOf = (text: string, id = "shape:w") => readSteps(recordsIn(text)[id]?.props.steps);

/**
 * Two people at once on one derivation, each a thing a student does: the
 * result every client agrees on, as `text | why` per step in order.
 */
export const stepsTogether = (first: string, second: string) => runSeeded(7, () => stepsPair(first, second));

/** `run` with Math.random seeded -- new ids are made with it -- so a test is one session every run. */
const runSeeded = <T>(seed: number, run: () => T): T => {
  const real = Math.random;
  Math.random = random(seed);
  try {
    return run();
  } finally {
    Math.random = real;
  }
};

const stepsPair = (first: string, second: string) => {
  const [a, b] = boards(2, [stepsShape("w", DERIVATION)]);
  const act = (one: Replica, what: string) => {
    const [verb, step, arg] = what.split(" ");
    if (verb === "type") typeStep(one, "shape:w", step, "text", Number(arg), "+0");
    else if (verb === "why") typeStep(one, "shape:w", step, "why", 0, "so ");
    else if (verb === "add") change(one, "shape:w", (props) => ({ steps: addStep(props.steps, step, "new", "", `n${one.doc.clientID}`).steps }));
    else if (verb === "remove") change(one, "shape:w", (props) => ({ steps: withoutStep(props.steps, step) }));
    else if (verb === "up") change(one, "shape:w", (props) => ({ steps: moveStep(props.steps, step, -1) }));
    else if (verb === "down") change(one, "shape:w", (props) => ({ steps: moveStep(props.steps, step, 1) }));
  };
  act(a, first);
  act(b, second);
  settle([a, b]);
  const text = a.text.toString();
  return {
    same: text === b.text.toString(),
    clean: scan(text)?.clean ?? false,
    steps: stepsOf(text).map((one) => `${one.text} | ${one.why}`),
  };
};

/**
 * THE GROUP TEST, with LOSS ACCOUNTING. `people` students in one board with a
 * derivation and a number line, for `rounds` rounds, hearing each other at
 * random: typing into lines and reasons (backslashes and quotes too -- it is
 * LaTeX), erasing, adding, removing and moving steps, dragging and adding
 * points, toggling open and closed, typing point labels, drawing intervals.
 *
 * Every character typed into a step is UNIQUE, so at the end each is
 * accounted for: still in its step (kept), erased by somebody who saw it,
 * gone with a step somebody removed (removing beats changing -- by design),
 * or LOST: missing with nobody having erased it or removed its step. Lost
 * is the number that has to be zero.
 */
export const mathUnderLoad = (...args: Parameters<typeof mathSession>) => runSeeded(args[2] * 7919 + 1, () => mathSession(...args));

const mathSession = (
  people: number,
  rounds: number,
  seed: number,
) => {
  const replicas = boards(people, [stepsShape("w", DERIVATION), lineShape("n")]);
  const roll = random(seed);
  let unique = 0;
  let madeCount = 0;
  let refused = 0;
  /** char -> where it was typed */
  const ledger = new Map<string, { step: string; field: "text" | "why" }>();
  const erasedChars = new Set<string>();
  const removedSteps = new Set<string>();
  const failures: string[] = [];
  for (let round = 0; round < rounds; round++) {
    for (const one of replicas) {
      if (roll() < 0.25) continue;
      const steps = readSteps(one.records.get("shape:w")?.props.steps);
      const step = steps[Math.floor(roll() * steps.length)];
      const choice = roll();
      if (choice < 0.4 && step) {
        const field = roll() < 0.75 ? "text" : "why";
        const count = 1 + Math.floor(roll() * 3);
        let typedText = "";
        const mine: string[] = [];
        for (let k = 0; k < count; k++) {
          const extra = roll();
          if (extra < 0.08) typedText += "\\";
          else if (extra < 0.12) typedText += '"';
          else {
            const char = String.fromCodePoint(0x4e00 + unique++);
            mine.push(char);
            typedText += char;
          }
        }
        const at = Math.floor(roll() * (step[field].length + 1));
        typeStep(one, "shape:w", step.id, field, at, typedText);
        // Only what reached the text: a keystroke into a record held broken is refused, and the editor puts it back.
        const now = one.text.toString();
        for (const char of mine)
          if (now.includes(char)) ledger.set(char, { step: step.id, field });
          else refused++;
      } else if (choice < 0.5 && step) {
        const field = roll() < 0.75 ? "text" : "why";
        const was = step[field];
        if (was.length > 0) {
          const at = Math.floor(roll() * was.length);
          erasedChars.add(was[at]);
          change(one, "shape:w", (props) => ({ steps: setStepText(props.steps, step.id, field, was.slice(0, at) + was.slice(at + 1)) }));
        }
      } else if (choice < 0.58) {
        change(one, "shape:w", (props) => ({ steps: addStep(props.steps, step?.id, "", "", `n${seed}-${madeCount++}`).steps }));
      } else if (choice < 0.63 && step && steps.length > 1) {
        removedSteps.add(step.id);
        change(one, "shape:w", (props) => ({ steps: withoutStep(props.steps, step.id) }));
      } else if (choice < 0.7 && step) {
        const by = roll() < 0.5 ? -1 : 1;
        change(one, "shape:w", (props) => ({ steps: moveStep(props.steps, step.id, by) }));
      } else {
        // The number line.
        const line = readLine(one.records.get("shape:n")?.props ?? {});
        const point = line.points[Math.floor(roll() * line.points.length)];
        const interval = line.intervals[Math.floor(roll() * line.intervals.length)];
        const pick = roll();
        change(one, "shape:n", (props) => {
          if (pick < 0.3 && point) return { points: changeItem(props.points, point.id, { x: Math.round(roll() * 10 - 5) }) };
          if (pick < 0.45 && point) return { points: changeItem(props.points, point.id, { open: !point.open }) };
          if (pick < 0.6 && point) return { points: changeItem(props.points, point.id, { text: point.label + "ab"[Math.floor(roll() * 2)] }) };
          if (pick < 0.7) return { points: withItem(props.points, `p${madeCount++}`, { x: Math.round(roll() * 10 - 5), open: false, text: "" }) };
          if (pick < 0.75 && point) return { points: withoutItem(props.points, point.id) };
          if (pick < 0.85 && interval) return { intervals: changeItem(props.intervals, interval.id, { to: roll() < 0.3 ? null : Math.round(roll() * 10 - 5) }) };
          if (pick < 0.93) return { intervals: withItem(props.intervals, `i${madeCount++}`, { from: Math.round(roll() * 4 - 5), to: Math.round(roll() * 4), fromOpen: roll() < 0.5, toOpen: roll() < 0.5 }) };
          if (interval) return { intervals: withoutItem(props.intervals, interval.id) };
          return {};
        });
      }
    }
    if (roll() < 0.5) {
      settle(replicas);
    } else {
      const [from, to] = [replicas[Math.floor(roll() * people)], replicas[Math.floor(roll() * people)]];
      if (from !== to) exchange(from.doc, to.doc);
      // Half the time read later, as a page does (on the next frame): its next write is made from what it read before.
      if (roll() < 0.5) to.records.flush();
    }
  }
  settle(replicas);
  const text = replicas[0].text.toString();
  if (!replicas.every((one) => one.text.toString() === text)) failures.push("diverged");
  let parsedRecords: Record<string, Shape> | undefined;
  try {
    parsedRecords = recordsIn(text);
  } catch {
    failures.push("does not parse");
  }
  const tally = { typed: ledger.size, refused, kept: 0, erased: 0, withRemovedStep: 0, lost: 0, misplaced: 0 };
  if (parsedRecords) {
    if (!scan(text)?.clean) failures.push("not clean");
    const w = parsedRecords["shape:w"];
    const n = parsedRecords["shape:n"];
    if (!w || !n) failures.push("a math shape is gone");
    // Valid as written: every step whole, every point and interval whole.
    for (const [id, one] of Object.entries((w?.props.steps ?? {}) as Record<string, any>))
      if (typeof one?.index !== "string" || typeof one?.text !== "string" || typeof one?.why?.text !== "string" || (one.gone !== undefined && one.gone !== true))
        failures.push(`step ${id} is not whole`);
    for (const [id, one] of Object.entries((n?.props.points ?? {}) as Record<string, any>))
      if (typeof one?.x !== "number" || typeof one?.open !== "boolean" || typeof one?.text !== "string") failures.push(`point ${id} is not whole`);
    for (const [id, one] of Object.entries((n?.props.intervals ?? {}) as Record<string, any>))
      if (!["number", "object"].includes(typeof one?.from) || !["number", "object"].includes(typeof one?.to) || typeof one?.fromOpen !== "boolean")
        failures.push(`interval ${id} is not whole`);
    const final = new Map(readSteps(w?.props.steps).map((one) => [one.id, one]));
    for (const [char, where] of ledger) {
      if (final.get(where.step)?.[where.field].includes(char)) tally.kept++;
      else if (erasedChars.has(char)) tally.erased++;
      else if (removedSteps.has(where.step)) tally.withRemovedStep++;
      else if (text.includes(char)) tally.misplaced++;
      else tally.lost++;
    }
    const textJson = JSON.stringify(Object.values(parsedRecords).sort((x, y) => (x.id < y.id ? -1 : 1)));
    for (const one of replicas)
      if (JSON.stringify(one.records.all().sort((x, y) => (x.id < y.id ? -1 : 1))) !== textJson)
        failures.push(`client ${one.doc.clientID} holds other records than the text says`);
  }
  return { failures, tally };
};

/** Many seeded group sessions: the failures, and the loss tally summed. */
export const mathSoak = (seeds: number, rounds: number, people?: number) => {
  const failedSeeds: string[] = [];
  const sum = { typed: 0, refused: 0, kept: 0, erased: 0, withRemovedStep: 0, lost: 0, misplaced: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const { failures, tally } = mathUnderLoad(people ?? 3 + (seed % 4), rounds, seed);
    if (failures.length > 0) failedSeeds.push(`seed ${seed}: ${failures.join("; ")}`);
    for (const key of Object.keys(sum) as (keyof typeof sum)[]) sum[key] += tally[key];
  }
  return { failedSeeds, ...sum };
};

/** A soak's verdict for a test: nothing diverged or broke, and nothing typed was lost. */
export const mathHoldsUp = (seeds: number, rounds: number) => {
  const result = mathSoak(seeds, rounds);
  return { failedSeeds: result.failedSeeds, lost: result.lost, misplaced: result.misplaced, typedSome: result.typed > seeds * rounds };
};

/**
 * The tutor fixes a wrong line (by the list it is given, as `edit` in
 * `operations.ts` does it) while the student is typing that line's reason: the
 * tutor's fix, typed in, and every keystroke of the student's are both there.
 */
export const tutorFixesWhileTyping = () =>
  runSeeded(11, () => {
    const [student, tutor] = boards(2, [stepsShape("w", [["2x + 3 = 7", ""], ["2x = 10", ""], ["x = 5", ""]])]);
    typeStep(student, "shape:w", "s2", "why", 0, "minus 3");
    change(tutor, "shape:w", (props) => ({
      steps: stepsAfter(props.steps, [
        { id: "s1", latex: "2x + 3 = 7" },
        { id: "s2", latex: "2x = 4" },
        { id: "s3", latex: "x = 2" },
      ]),
    }));
    settle([student, tutor]);
    const text = student.text.toString();
    return { same: text === tutor.text.toString(), steps: stepsOf(text).map((one) => `${one.text} | ${one.why}`) };
  });

/**
 * Somebody's typing reaches this client's text, and before this client has
 * READ it (a page reads on the next frame) this client types too -- its
 * write made from the record as it last read it. Both people's characters
 * are kept, and so is a value somebody else set in the meantime.
 */
export const writeBeforeRead = () =>
  runSeeded(13, () => {
    const [a, b] = boards(2, [stepsShape("w", DERIVATION)]);
    typeStep(b, "shape:w", "s2", "why", 0, "BB");
    change(b, "shape:w", () => ({ w: 555 }));
    exchange(b.doc, a.doc); // heard, not read
    typeStep(a, "shape:w", "s2", "why", 99, "aa");
    typeStep(a, "shape:w", "s1", "text", 0, "y");
    settle([a, b]);
    const text = a.text.toString();
    return {
      same: text === b.text.toString(),
      steps: stepsOf(text).map((one) => `${one.text} | ${one.why}`),
      w: recordsIn(text)["shape:w"].props.w,
      store: readSteps(a.records.get("shape:w")?.props.steps)[1]?.why,
    };
  });

/**
 * Two people at once on one number line, each doing one thing to the point
 * at 3 (open, labeled "edge"): the line every client agrees on.
 */
export const lineTogether = (first: string, second: string) =>
  runSeeded(17, () => {
    const [a, b] = boards(2, [lineShape("n")]);
    for (const [one, act] of [
      [a, first],
      [b, second],
    ] as const) {
      const [verb, arg] = act.split(" ");
      if (verb === "toggle") change(one, "shape:n", (props) => ({ points: changeItem(props.points, "p1", { open: false }) }));
      else if (verb === "drag") change(one, "shape:n", (props) => ({ points: changeItem(props.points, "p1", { x: Number(arg) }) }));
      else if (verb === "label") change(one, "shape:n", (props) => ({ points: changeItem(props.points, "p1", { text: `edge${arg}` }) }));
      else if (verb === "remove") change(one, "shape:n", (props) => ({ points: withoutItem(props.points, "p1") }));
      else if (verb === "add") change(one, "shape:n", (props) => ({ points: withItem(props.points, `q${one.doc.clientID}`, { x: Number(arg), open: false, text: "" }) }));
    }
    settle([a, b]);
    const text = a.text.toString();
    const line = readLine(recordsIn(text)["shape:n"].props as Record<string, unknown>);
    return {
      same: text === b.text.toString(),
      clean: scan(text)?.clean === true,
      points: line.points.map((one) => `${one.x}${one.open ? "o" : "•"}${one.label ? ` ${one.label}` : ""}`),
    };
  });

/**
 * One point changed by three people knowing different amounts: the second
 * changes it, the fourth again having seen that, the fifth having seen
 * neither. The last two land side by side, nothing deleted between them --
 * `-2-1`, `truefalse` -- which no rule settled, and the board's file stayed
 * broken for good. The point every client agrees on.
 */
export const changeUnseen = (field: "x" | "open", values: [number | boolean, number | boolean, number | boolean]) =>
  runSeeded(19, () => {
    const replicas = boards(5, [lineShape("n")]);
    const set = (one: Replica, value: number | boolean) =>
      change(one, "shape:n", (props) => ({ points: changeItem(props.points, "p1", { [field]: value }) }));
    set(replicas[1], values[0]);
    exchange(replicas[1].doc, replicas[3].doc);
    replicas[3].records.flush();
    set(replicas[3], values[1]);
    set(replicas[4], values[2]);
    settle(replicas);
    const text = replicas[0].text.toString();
    const point = readLine(recordsIn(text)["shape:n"].props as Record<string, unknown>).points[0];
    return { same: replicas.every((one) => one.text.toString() === text), clean: scan(text)?.clean === true, x: point?.x, open: point?.open };
  });

/**
 * One step moved by three people knowing different amounts -- the second
 * moves it, the fourth moves it again having seen that, the fifth having
 * seen neither -- while the third types into another step. The two last
 * moves' places land side by side, `"index": "J""9"`; left so, the whole
 * derivation was rewritten as one client knew it, and the typing was gone.
 */
export const moveUnseen = () =>
  runSeeded(23, () => {
    const replicas = boards(5, [stepsShape("w", DERIVATION)]);
    const move = (one: Replica, by: -1 | 1) => change(one, "shape:w", (props) => ({ steps: moveStep(props.steps, "s2", by) }));
    move(replicas[1], 1);
    exchange(replicas[1].doc, replicas[3].doc);
    replicas[3].records.flush();
    move(replicas[3], -1);
    move(replicas[4], -1);
    typeStep(replicas[2], "shape:w", "s1", "text", 0, "y");
    settle(replicas);
    const text = replicas[0].text.toString();
    return {
      same: replicas.every((one) => one.text.toString() === text),
      clean: scan(text)?.clean === true,
      steps: stepsOf(text).map((one) => one.text),
    };
  });

/**
 * A board file laid out one record per line, with `records` lines as given,
 * read by its layout alone: whether the records' own syntax is sound, and
 * each problem as `line: message`. A record whose own value is broken (the
 * `{"id":` lines here are not) would still be read; this is about what lies
 * between records.
 */
export const commasByLine = (records: string[]) => {
  const text = ['{', '  "schema": {},', '  "records": {', ...records.map((one) => `    ${one}`), "  }", "}"].join("\n");
  const shape = byLines(text);
  return {
    sound: shape?.records?.sound ?? null,
    problems: (shape?.problems ?? []).map((one) => `${one.line}: ${one.message}`),
  };
};

/** A number line as a new one is, with nothing on it -- or as one was before `pointsJson([])` held something: `{}`. */
const bareLine = (points: Record<string, unknown> = pointsJson([])): Shape => ({
  ...lineShape("n"),
  props: { ...lineShape("n").props, points },
});

/**
 * Two people put the first point on a line at once, and one of them has
 * heard the other's but not read it when they open their own: what the
 * text was like at that moment, and whether the point is open for both.
 */
export const openBeforeRead = (points?: Record<string, unknown>) => {
  const [a, b] = boards(2, [bareLine(points)]);
  for (const one of [a, b])
    change(one, "shape:n", (props) => ({ points: withItem(props.points, `p${one.doc.clientID}`, { x: 0, open: false, text: "" }) }));
  exchange(b.doc, a.doc);
  const parsed = scan(a.text.toString())!.records!.entries.every(({ key, value }) => parsesAs(key, a.text.toString().slice(value.offset, value.offset + value.length)));
  change(a, "shape:n", (props) => ({ points: changeItem(props.points, `p${a.doc.clientID}`, { open: true }) }));
  settle([a, b]);
  return {
    parsed,
    same: a.text.toString() === b.text.toString(),
    points: readLine(recordsIn(a.text.toString())["shape:n"].props).points.map((one) => (one.open ? "open" : "closed")),
  };
};

/**
 * Two to four people at once on a new number line, each changing ONLY the
 * points they put there -- hearing the others at random and reading late,
 * as a page does. Nobody else touches them, so at the end each is as its
 * owner last left it: the ones that are not, and how many changes were
 * turned away.
 */
export const ownPointsHold = (seeds: number, rounds: number) => {
  const undone: string[] = [];
  let refused = 0;
  for (let seed = 1; seed <= seeds; seed++)
    runSeeded(seed, () => {
      const people = 2 + (seed % 3);
      const replicas = boards(people, [bareLine()]);
      const roll = random(seed);
      const lefts = replicas.map(() => new Map<string, { x: number; open: boolean; text: string }>());
      let made = 0;
      for (let round = 0; round < rounds; round++) {
        for (const [n, one] of replicas.entries()) {
          if (roll() < 0.3) continue;
          const ids = [...lefts[n].keys()];
          const id = ids[Math.floor(roll() * ids.length)];
          const pick = roll();
          const was = id === undefined || pick < 0.2 ? undefined : lefts[n].get(id)!;
          const point = was === undefined ? `p${made++}` : id;
          const now = { ...(was ?? { x: 0, open: false, text: "" }) };
          if (was === undefined || pick >= 0.75) now.x = Math.round(roll() * 10 - 5);
          else if (pick < 0.5) now.open = !now.open;
          else now.text += "abc"[Math.floor(roll() * 3)];
          lefts[n].set(point, now);
          const line = one.records.get("shape:n")!;
          const points = was === undefined ? withItem(line.props.points, point, now) : changeItem(line.props.points, point, now);
          refused += one.records.write((writer) => writer.put({ ...line, props: { ...line.props, points } })).refusedIds.length;
        }
        const [from, to] = [replicas[Math.floor(roll() * people)], replicas[Math.floor(roll() * people)]];
        if (from !== to) exchange(from.doc, to.doc);
        if (roll() < 0.5) to.records.flush();
        if (roll() < 0.2) settle(replicas);
      }
      settle(replicas);
      const points = recordsIn(replicas[0].text.toString())["shape:n"].props.points as Record<string, unknown>;
      for (const left of lefts)
        for (const [id, one] of left)
          if (JSON.stringify(points[id]) !== JSON.stringify(one)) undone.push(`seed ${seed}, ${id}: ${JSON.stringify(points[id])}, left as ${JSON.stringify(one)}`);
    });
  return { undone, refused };
};
