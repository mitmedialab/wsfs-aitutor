/** What `blocks.ts`'s tests call. Imported by `blocks.ts` as a type only. */
import { keep } from "./blocks";

const blocksOf = (letters: string) =>
  letters
    .split(" ")
    .filter(Boolean)
    .map((html, at) => ({ html, line: at + 1, end: at + 1 }));

/** For each block of `next`, where it was in `before`; `null` when it is new. */
export const keptThrough = (before: string, next: string) => {
  const was = keep([], blocksOf(before));
  const at = new Map(was.map(({ key }, index) => [key, index]));
  return keep(was, blocksOf(next)).map(({ key }) => at.get(key) ?? null);
};
