/**
 * What `snapshot.ts`'s tests call: a snapshot taken in `world.harness.ts`, and
 * `describeTabs` over entries written as `[entry, path, where]`. Imported by
 * `snapshot.ts` as a type only.
 */
import { InView } from "./inview.svelte";
import { OpenFile } from "./open-file.svelte";
import { RunHistory } from "./runs.svelte";
import { createSnapshotTaker, describeTabs } from "./snapshot";
import { createWorld, pass } from "./world.harness";

/**
 * Two people have a file open. The classmate types, and a moment later, or once
 * it is `saved`, this person takes a snapshot, having typed first (`types`), or
 * being somebody who may only read. What this person's screen said, what the
 * version that the snapshot names says, and how many saves it took.
 */
export const takeASnapshot = async ({ saved = false, types = false, readonly = false }: { saved?: boolean; types?: boolean; readonly?: boolean }) => {
  const { server, openPage, saves } = createWorld({ f: "a\n" });
  const classmate = await openPage(undefined, { by: "classmate" });
  const { rooms, workspace } = await openPage(undefined, { readonly });
  const file = new OpenFile({ id: "E-f", path: "f" } as never, rooms, {}, workspace, readonly);
  file.share("a\n");
  await classmate.open();
  await pass(2_000);

  classmate.type("theirs\n", { isSaved: saved });
  await pass(saved ? 5_000 : 250);
  if (types) {
    rooms.get("E-f")!.text.insert(0, "mine\n");
    file.sharedText!.reportWrite();
  }
  const before = saves.size;
  const screen = file.sharedText!.source;
  const take = createSnapshotTaker({ workspace, openFiles: new Map([[file.id, file]]), inView: new InView(), runs: new RunHistory({ remember: false }) });
  const [entry] = take({ resolveDirty: true }).entries;
  const taken = saves.size - before;
  await pass(5_000);
  const version = entry!.storedTransaction ?? entry!.versions.content!;
  return { screen, named: server.everHad.get(version) ?? server.versions("f")[server.versionIds("f").indexOf(version)], saves: taken };
};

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
