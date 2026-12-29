/**
 * What `snapshot.ts`'s tests call: a snapshot taken in `world.harness.ts`, and
 * `describeTabs` over entries written as `[entry, path, where]`. Imported by
 * `snapshot.ts` as a type only.
 */
import { InView } from "./inview.svelte";
import { OpenFile } from "./open-file.svelte";
import { RunHistory } from "./runs.svelte";
import { createSnapshotTaker, describeTabs, submitSnapshot } from "./snapshot";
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
  file.share("a\n", server.versionIds("f")[0]!);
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
  const version = entry!.versions.content!;
  return { screen, named: server.everHad.get(version) ?? server.versions("f")[server.versionIds("f").indexOf(version)], saves: taken };
};

/**
 * A run of a file whose text on screen is of no document: the backend is slow to give
 * it, and a classmate's typing became the file meanwhile; or bytes were written over
 * the file, and maybe a line typed since. What the screen said, what the version that
 * the server's snapshot names says, and how many texts were sent for it.
 */
export const takeASnapshotOfNoDocument = async (how: "the document hasn't come" | "bytes were written over it" | "and then it was typed in") => {
  const { server, openPage } = createWorld({ f: "a\n" });
  const [{ rooms, workspace, client }, classmate] = [await openPage(), await openPage(undefined, { by: "classmate" })];
  const isSlow = how === "the document hasn't come";
  if (isSlow) client.transport.openDocument = () => new Promise(() => {});
  await classmate.open();
  const file = new OpenFile({ id: "E-f", path: "f" } as never, rooms, {}, workspace, false);
  // What the panel read is older than the file by now, so that no document can begin here.
  if (isSlow) {
    classmate.type("theirs\n");
    await pass(5_000);
  }
  file.share("a\n", server.versionIds("f")[0]!);
  await pass(5_000);
  const { text } = rooms.get("E-f")!;
  const type = async (line: string) => {
    text.insert(text.length, line);
    file.sharedText!.reportWrite();
    await pass(5_000);
  };
  if (!isSlow) {
    await type("mine\n");
    server.storeBytes("f", "image/png");
    await pass(5_000);
  }
  if (how === "and then it was typed in") {
    text.insert(text.length, "more\n");
    file.sharedText!.reportWrite();
  }
  const before = server.everHad.size;
  const screen = file.sharedText!.source;
  const take = createSnapshotTaker({ workspace, openFiles: new Map([[file.id, file]]), inView: new InView(), runs: new RunHistory({ remember: false }) });
  const { transaction } = submitSnapshot(workspace, take, "run").submission;
  await pass(5_000);
  return { screen, named: server.everHad.get(server.snapshots.get(transaction)?.get("E-f") ?? ""), saves: server.everHad.size - before };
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
