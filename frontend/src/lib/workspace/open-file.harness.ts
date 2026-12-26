/** What `open-file.svelte.ts`'s tests call: a file opened in `world.harness.ts`. Imported by it as a type only. */
import { SharedTextFile } from "./open-file.svelte";
import { createWorld, pass, type Page } from "./world.harness";

/**
 * Two people who never had the file open here open it while the backend is
 * away, one of whom may only read. What each one's editor shows, and whether it
 * can be typed in, then and once the backend is back. A program wrote meanwhile.
 */
export const openWhileTheBackendIsAway = async () => {
  const { server, openPage, backendAway } = createWorld({ f: "a\n" });
  const pages = [await openPage(), await openPage(undefined, { by: "teacher", readonly: true })];
  backendAway(true, pages);
  const open = ({ rooms, workspace }: Page, readonly: boolean) => new SharedTextFile("E-f", "f", "a\n", rooms, {}, workspace, readonly);
  const files = { mine: open(pages[0]!, false), readers: open(pages[1]!, true) };
  const look = (file: SharedTextFile) => ({ says: file.source, readonly: file.file.readonly });
  const lookAtBoth = () => ({ mine: look(files.mine), readers: look(files.readers) });
  await pass(5_000);
  const waiting = lookAtBoth();
  server.store("f", "a\nwritten\n");
  backendAway(false, pages);
  await pass(20_000);
  return { waiting, here: lookAtBoth() };
};
