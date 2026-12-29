/** What `delta.ts`'s tests call. Imported by `delta.ts` as a type only. */
import { applyDelta, deltaBetween, mergeLines } from "./delta";

const PAIRS: [string, string][] = [
  ["", ""],
  ["", "all new\n"],
  ["all gone\n", ""],
  ["a\nb\nc\n", "a\nB\nc\nd\n"],
  ["def f():\n    return 1\n", "def f(x):\n    y = x\n    return y\n"],
  ["emoji 👋 here", "emoji 👋👋 there"],
  ["x".repeat(2500), "y".repeat(2600)],
  ["same start, different end", "same start, other ending entirely"],
];

export const roundTrips = () =>
  PAIRS.every(([before, after]) => applyDelta(before, deltaBetween(before, after)) === after);

/**
 * A file of `length` lines with one line changed near its top and one added
 * near its end: how many characters the delta takes out and puts in, which
 * is all of them that anybody typing between the two would notice.
 */
export const twoPlacesFarApart = (length: number) => {
  const before = Array.from({ length }, (_, n) => `line ${n} of a file\n`);
  const after = [...before];
  after[1] = "line one of a file\n";
  after.splice(length - 2, 0, "added\n");
  const [from, to] = [before.join(""), after.join("")];
  const delta = deltaBetween(from, to);
  return {
    isRight: applyDelta(from, delta) === to,
    changed: delta.reduce((sum, op) => sum + ("delete" in op ? op.delete.length : "insert" in op ? op.insert.length : 0), 0),
  };
};

/** Two long texts with nothing in common, as the lengths of what the delta says. */
export const bigRewrite = () =>
  deltaBetween("a".repeat(3000), "b".repeat(3000)).map((op) =>
    "delete" in op
      ? { delete: op.delete.length }
      : "insert" in op
        ? { insert: op.insert.length }
        : op,
  );

/**
 * Two people change one text at random, each without the other, and what both make is
 * put together. Every line is numbered: those that somebody wrote and that aren't
 * there, that both kept and isn't, or that one took out, nobody changed, and is.
 */
export const mergeAtRandom = () => {
  let seed = 7;
  const random = (most: number) => (seed = (seed * 48_271) % 2_147_483_647) % most;
  let made = 0;
  const change = (lines: string[], by: string) =>
    lines.flatMap((line) => {
      const does = random(8);
      if (does === 0) return [];
      if (does === 1) return [`${line} ${by}${(made += 1)}`];
      if (does === 2) return [line, `${by}${(made += 1)}`];
      return [line];
    });
  const lost: string[] = [];
  for (let n = 0; n < 500; n += 1) {
    const before = Array.from({ length: random(12) }, () => `line ${(made += 1)}`);
    const [after, now] = [change(before, "own"), change(before, "typed")];
    const end = random(2) === 0 ? "\n" : "";
    const [first, second, third] = [before, after, now].map((lines) => (lines.length > 0 ? lines.join("\n") + end : "")) as [string, string, string];
    const merged = mergeLines(first, second, third).split("\n");
    const wanted = [...after, ...now].filter((line) => !before.includes(line) || (after.includes(line) && now.includes(line)));
    const unwanted = before.filter((line) => !after.includes(line) || !now.includes(line));
    if (wanted.some((line) => !merged.includes(line)) || unwanted.some((line) => merged.includes(line))) lost.push(JSON.stringify([first, second, third, merged]));
  }
  return { lost };
};
