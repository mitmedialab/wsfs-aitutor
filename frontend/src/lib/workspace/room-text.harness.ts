/**
 * What `room-text.ts`'s tests call: a room's text, made in a document of its
 * own, with typing carried into it. Imported by `room-text.ts` as a type
 * only.
 */
import * as Y from "yjs";
import { carryIn, merge } from "./room-text";

/**
 * What a room that says `theirs` says once typing done in an editor that
 * opened on `base`, before it was bound, is carried into it.
 */
export const carryIntoRoom = (base: string, ours: string, theirs: string) => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, theirs);
  carryIn(text, base, ours);
  return text.toString();
};

/** The lines, in order of the alphabet, of a file whose placeholder two people replaced without seeing each other. */
export const typeOverTheSameWords = () =>
  merge("f()\n    pass\n", "f()\n    return x + 1\n", "f()\n    print(x)\n").split("\n").sort();

/**
 * A long file one person typed at the end of before their editor was bound,
 * while somebody else, whose lines are alike, added at the top of it and at
 * the end. What became of all their lines: how many are missing, how many are
 * there twice, and how many are nobody's. Merged many times over: which of two
 * texts typed in one place comes first is by an id made anew each time.
 */
export const mergeALongFile = () => {
  const lines = (who: string, from: number, to: number, says = "why is this zero") =>
    Array.from({ length: to - from }, (_, n) => `# ${who}-${from + n} ${says}`);
  const file = lines("first", 100, 160);
  const [top, end, typed] = [lines("theirs", 100, 115), lines("theirs", 200, 225, "print the total"), lines("ours", 100, 112)];
  const all = new Set([...file, ...top, ...end, ...typed, ""]);
  const outcomes = Array.from({ length: 20 }, () => {
    const merged = merge(
      file.join("\n"),
      [...file, ...typed].join("\n"),
      [file[0], ...top, ...file.slice(1), "", ...end].join("\n"),
    ).split("\n");
    return {
      missing: [...all].filter((line) => !merged.includes(line)).length,
      twice: merged.length - new Set(merged).size,
      nobodys: merged.filter((line) => !all.has(line)).length,
    };
  });
  const most = (of: keyof (typeof outcomes)[number]) => Math.max(...outcomes.map((one) => one[of]));
  return { missing: most("missing"), twice: most("twice"), nobodys: most("nobodys") };
};
