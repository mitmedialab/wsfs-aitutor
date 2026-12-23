/**
 * What `registry.svelte.ts`'s tests call: documents opened, touched and
 * closed the way editors do it, with the clock under the test's control.
 * Imported by `registry.svelte.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { documents, readThenEdit, type DocumentHandle } from "./registry.svelte";

const handle = (path: string, entry = path): DocumentHandle => ({
  entry,
  path,
  format: "cards",
  text: () => "{}",
  describe: () => "",
  picture: async () => undefined,
  edit: () => ({ ok: true, messages: [] }),
});

/** A registry with nothing in it, and a clock that moves only when `tick` says. */
const fresh = () => {
  for (const one of documents.all) documents.unregister(one.entry);
  vi.useFakeTimers({ now: 1_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return () => vi.setSystemTime(Date.now() + 1);
};

/** Opens each path in turn, then touches some, a millisecond apart: what the registry then lists. */
export const registerThenMarkActive = (paths: string[], activePaths: string[]) => {
  const tick = fresh();
  for (const path of paths) {
    tick();
    documents.register(handle(path));
  }
  for (const path of activePaths) {
    tick();
    documents.markActive(path);
  }
  return { all: documents.all.map((one) => one.path), current: documents.current?.path ?? null };
};

/**
 * A panel remounted for the same file: the new panel registers its handle
 * before the old one's teardown closes the file with the old handle. Which
 * panel's handle is left, by what its `describe` says.
 */
export const remountPanel = () => {
  fresh();
  const before = { ...handle("deck.cards", "e1"), describe: () => "the old panel's" };
  const after = { ...handle("deck.cards", "e1"), describe: () => "the new panel's" };
  documents.register(before);
  documents.register(after);
  documents.unregister("e1", before);
  return { open: documents.all.length, current: documents.current?.describe() ?? null };
};

/** An editor closing its file the way every editor does, with the handle it registered: how many are left open. */
export const closeWithItsHandle = () => {
  fresh();
  const mine = handle("deck.cards", "e1");
  documents.register(mine);
  documents.unregister("e1", mine);
  return documents.all.length;
};

/** A file renamed while its editor is open: what each path finds, and what is left once the editor closes. */
export const renameWhileOpen = () => {
  fresh();
  const mine = handle("deck.cards", "e1");
  documents.register(mine);
  documents.rename("e1", "week-2/deck.cards");
  const found = (path: string) => documents.all.find((one) => one.path === path)?.path ?? null;
  const [byOldPath, byNewPath] = [found("deck.cards"), found("week-2/deck.cards")];
  documents.unregister("e1", mine);
  return { byOldPath, byNewPath, openAfterClosing: documents.all.length };
};

/** A file closed by its id alone: how many are left open. */
export const closeByEntry = () => {
  fresh();
  documents.register(handle("deck.cards", "e1"));
  documents.register(handle("song.beat", "e2"));
  documents.unregister("e1");
  return documents.all.map((one) => one.path);
};

/** Opens each path in turn, then asks for one the way the tutor names it. */
export const registerThenFind = (paths: string[], requestedPath: string | null) => {
  const tick = fresh();
  for (const path of paths) {
    tick();
    documents.register(handle(path));
  }
  return documents.find(requestedPath ?? undefined)?.path ?? null;
};

/**
 * The text each edit is said to have been worked out from: one before
 * anything was read, then one after a read, the file having changed since.
 */
export const editBeforeAndAfterRead = async () => {
  let now = '{"title":"read"}';
  const reads: (string | null)[] = [];
  const sharedHandle = readThenEdit({
    ...handle("deck.cards"),
    text: () => now,
    edit: (_edits, read) => {
      reads.push(read ?? null);
      return { ok: true, messages: [] };
    },
  });
  await sharedHandle.edit([]);
  sharedHandle.text();
  now = '{"title":"changed since"}';
  await sharedHandle.edit([]);
  return reads;
};
