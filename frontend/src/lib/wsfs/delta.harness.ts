/** What `delta.ts`'s tests call. Imported by `delta.ts` as a type only. */
import { applyDelta, deltaBetween, deltaByLine, invertDelta } from "./delta";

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

export const roundTripsByLine = () =>
  PAIRS.every(([before, after]) => applyDelta(before, deltaByLine(before, after)) === after);

/** Two long texts with nothing in common, as the lengths of what the delta says. */
export const bigRewrite = () =>
  deltaBetween("a".repeat(3000), "b".repeat(3000)).map((op) =>
    "delete" in op
      ? { delete: op.delete.length }
      : "insert" in op
        ? { insert: op.insert.length }
        : op,
  );
