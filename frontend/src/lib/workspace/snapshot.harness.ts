/**
 * What `snapshot.ts`'s tests call: `describeTabs` over entries written as
 * `[entry, path, where]`. Imported by `snapshot.ts` as a type only.
 */
import { describeTabs } from "./snapshot";

/** Where the person is, from these entries and the entry in focus (`null` for none). */
export const describeTabsOf = (
  focused: string | null,
  entries: [entry: string, path: string, where: "on screen" | "behind" | "closed"][],
) => {
  const tabs = describeTabs(
    entries.map(([entry, path, where]) => ({ entry, path, open: where !== "closed", visible: where === "on screen" })),
    focused ?? undefined,
  );
  return { focusedPath: tabs.focusedPath ?? null, backgroundTabPaths: tabs.backgroundTabPaths };
};
