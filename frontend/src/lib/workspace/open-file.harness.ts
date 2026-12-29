/** What `open-file.svelte.ts`'s tests call: a file opened in `world.harness.ts`. Imported by it as a type only. */
import { InView } from "./inview.svelte";
import { OpenFile, SharedTextFile } from "./open-file.svelte";
import { openFilesOverride } from "./override";
import { createRunRecorder, Model } from "./recording";
import { RunHistory } from "./runs.svelte";
import { createSnapshotTaker } from "./snapshot";
import { createTutorAsker } from "./tutor-question";
import { createMachine, createWorld, pass, type Page } from "./world.harness";

/**
 * Two people who never had the file open here open it while the backend is
 * away, one of whom may only read. `isTypedIn`: somebody else has typed in it
 * before. What each one's editor shows, and whether it can be typed in, then and
 * once the backend is back. A program wrote meanwhile.
 */
export const openWhileTheBackendIsAway = async ({ isTypedIn = false }: { isTypedIn?: boolean }) => {
  const { server, file, openPage, backendAway } = createWorld({ f: "a\n" });
  if (isTypedIn) {
    const before = await openPage(undefined, { by: "classmate" });
    await before.open();
    before.type("typed\n");
    await pass(5_000);
    before.kill();
  }
  const pages = [await openPage(), await openPage(undefined, { by: "teacher", readonly: true })];
  for (const page of pages) await page.workspace.read("f");
  backendAway(true, pages);
  const open = ({ rooms, workspace }: Page, readonly: boolean) => new SharedTextFile("E-f", "f", "a\n", undefined, rooms, {}, workspace, readonly);
  const files = { mine: open(pages[0]!, false), readers: open(pages[1]!, true) };
  const look = (one: SharedTextFile) => ({ says: one.source, readonly: one.file.readonly });
  const lookAtBoth = () => ({ mine: look(files.mine), readers: look(files.readers) });
  await pass(5_000);
  const waiting = lookAtBoth();
  server.store("f", `${file()}written\n`);
  backendAway(false, pages);
  await pass(20_000);
  return { waiting, here: lookAtBoth() };
};

type Cause = "a pause" | "a run" | "a question" | "the tab is closed" | "the page is hidden" | "the page goes" | "a program here" | "an older version" | "typing at once";

/**
 * A line typed in an open file, or written into it, is saved because of `cause`,
 * by what the app does then. Where the version that has it came from, as the
 * server has it. `withNoConnection`: the page is gone before there is one, and
 * the file's workspace is opened again on the same machine.
 */
export const saveBecauseOf = async (cause: Cause, withNoConnection = false) => {
  const { server, openPage, backendAway } = createWorld({ f: "a\n" });
  const machine = createMachine();
  const page = await openPage(machine);
  const { workspace, rooms } = page;
  const file = new OpenFile({ id: "E-f", path: "f" } as never, rooms, {}, workspace, false);
  file.share("a\n", server.versionIds("f")[0]!);
  const classmate = cause === "typing at once" ? await openPage(undefined, { by: "classmate" }) : undefined;
  await classmate?.open();
  await pass(2_000);
  const openFiles = new Map([[file.id, file]]);
  const runs = new RunHistory({ remember: false });
  const snapshot = createSnapshotTaker({ workspace, openFiles, inView: new InView(), runs });
  if (withNoConnection) backendAway(true, [page]);

  const { text } = rooms.get("E-f")!;
  if (cause === "a program here")
    openFilesOverride({ mapping: { of: () => "E-f" } as never, openFiles }).put("f", "a\ntyped\n", "a\n");
  else if (cause === "an older version") void workspace.restore("E-f", server.versionIds("f")[0]!);
  else {
    text.insert(text.length, "typed\n");
    file.sharedText!.reportWrite();
  }
  if (classmate) {
    // Neither has seen the other's: one save is the file's, and the other is beside it.
    void file.sharedText!.store();
    classmate.type("theirs\n");
  }
  if (cause === "a run") {
    const goingRuns = { begin: () => ({ transaction: "RUN", end: () => [], forget: () => {} }) };
    const record = createRunRecorder({ workspace, snapshot, openFiles, goingRuns, model: new Model(), reportAction: () => {} });
    void record({ entry: "E-f", at: "now", result: Promise.resolve({ ok: true } as never), outputs: () => [] });
  } else if (cause === "a question") {
    const conversation = { ask: async () => undefined } as never;
    const ask = createTutorAsker({ workspace, snapshot, openFiles, runs, conversation, reportAction: () => {}, settings: () => ({ model: undefined, thinking: undefined }) });
    void ask("why?");
  } else if (cause === "the tab is closed") file.sharedText!.dispose();
  else if (cause === "the page is hidden") file.sharedText!.keepWhatWasTyped();
  else if (cause === "the page goes") {
    file.sharedText!.rescueWhatWasTyped();
    page.kill();
  }
  // Longer than a save takes to be in the outbox, and than a pause is.
  await pass(5_000);
  if (withNoConnection) {
    page.kill();
    backendAway(false, []);
    await openPage(machine);
    await pass(10_000);
  }
  // The first that has it: once the server does, the documents' host says it as well.
  const says = cause === "an older version" ? "a\n" : cause === "typing at once" ? "theirs\n" : "typed\n";
  const made = server.versionIds("f").slice(1).filter((_, n) => {
    const version = server.versions("f")[n + 1]!;
    return version.includes(says) && (cause !== "typing at once" || version.includes("typed\n"));
  });
  return server.origins.get(made[0] ?? "") ?? "in no version";
};
