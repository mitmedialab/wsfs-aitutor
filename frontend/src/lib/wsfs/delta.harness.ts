/** What `delta.ts`'s tests call. Imported by `delta.ts` as a type only. */
import { applyDelta, deltaBetween, invertDelta } from "./delta";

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

export const roundTrips = () => ({
  forward: PAIRS.every(([before, after]) => applyDelta(before, deltaBetween(before, after)) === after),
  back: PAIRS.every(
    ([before, after]) => applyDelta(after, invertDelta(deltaBetween(before, after))) === before,
  ),
});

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
