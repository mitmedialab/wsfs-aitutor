/**
 * What `snapshot.ts`'s tests call: `whereFrom` over entries written as
 * `[entry, path, where]`. Imported by `snapshot.ts` as a type only.
 */
import { whereFrom } from "./snapshot";

/** Where the person is, from these entries and the entry in front (`null` for none). */
export const whereOf = (front: string | null, entries: [entry: string, path: string, where: "on screen" | "behind" | "closed"][]) => {
  const said = whereFrom(
    entries.map(([entry, path, where]) => ({ entry, path, open: where !== "closed", visible: where === "on screen" })),
    front ?? undefined,
  );
  return { front: said.front ?? null, behind: said.behind };
};
