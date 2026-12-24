/** What `format.ts`'s crowd test calls. Imported by `format.ts` as a type only. */
import { random } from "../../json/parse.harness";
import { hearSome, openTogether, settleAll, type Person as PersonWith } from "../../json/people.harness";
import { JsonDocument, layout } from "../../json/document";
import type { Json } from "../../json/parse";
import { MATRIX, type Transformation } from "./format";

const START = `${layout({
  title: "A shear",
  notes: "Which line stays put?",
  matrix: [[1, 1], [0, 1]],
  vectors: [{ id: "v", label: "v", x: 1, y: 2, by: "" }, { id: "w", label: "w", x: -1, y: 0, by: "" }],
} as Json)}\n`;

type Person = PersonWith<{ file: JsonDocument<Transformation> }>;

/**
 * `people` in one file for `rounds`, each doing one thing a round as
 * `MatrixView` would and hearing each other one at the rate `hear`; then all
 * hear and settle. What went wrong, a line for each session it did in.
 */
export const crowd = (seeds: number, rounds: number, hear: number, people: number) => {
  const wrong: string[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const next = random(seed * 7919);
    const pick = <T>(all: readonly T[]) => all[Math.floor(next() * all.length)];
    const number = () => Math.round(next() * 10 - 5);
    const made = new Set(["v", "w"]);
    const removed = new Set<string>();
    const all: Person[] = openTogether(people, START, (text) => ({ file: new JsonDocument(text, MATRIX, { schedule: () => {} }) }));
    const act = ({ file }: Person, id: string) => {
      const { vectors, notes } = file.current;
      const roll = next();
      const vector = vectors.length > 0 ? pick(vectors) : undefined;
      const at = vector && file.placeOf("vectors", vector.id);
      if (roll < 0.3) file.edit([{ op: "set", path: ["matrix"], value: [[number(), number()], [number(), number()]] }]);
      else if (roll < 0.5) file.type(["notes"], `${notes}${pick(["x", '"', "\n"])}`, notes);
      else if (roll < 0.7) {
        if (file.edit([{ op: "insert", path: ["vectors"], value: { id, label: id, x: 1, y: 2, by: "" } }]).ok) made.add(id);
      } else if (at !== undefined && roll < 0.9)
        file.edit([{ op: "set", path: ["vectors", at, "x"], value: number() }, { op: "set", path: ["vectors", at, "y"], value: number() }]);
      else if (at !== undefined && file.edit([{ op: "remove", path: ["vectors", at] }]).ok) removed.add(vector!.id);
    };
    for (let round = 0; round < rounds; round++) {
      for (const [n, person] of all.entries()) if (next() < 0.7) act(person, `n${round}p${n}`);
      hearSome(all, next, hear, (to) => to.file.flush());
    }
    settleAll(all, (one) => one.file);
    const text = all[0].text.toString();
    if (all.some((one) => one.text.toString() !== text)) wrong.push(`${seed}: copies differ`);
    try {
      const ids = new Set(MATRIX.read(JSON.parse(text) as Json).vectors.map((one) => one.id));
      const lost = [...made].filter((id) => !ids.has(id) && !removed.has(id));
      if (lost.length > 0) wrong.push(`${seed}: ${lost.join(", ")} gone, and nobody removed it`);
    } catch {
      wrong.push(`${seed}: does not read: ${/"matrix"[\s\S]{0,160}/.exec(text)?.[0].replace(/\s+/g, "")}`);
    }
  }
  return { wrong };
};
