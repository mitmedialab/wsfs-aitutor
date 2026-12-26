/**
 * What `aside.ts`'s tests call: the notes over `fake-indexeddb`, a fresh and
 * empty one for every test, with other pages' notes put there directly and
 * the locks of the ones still open answered by a stand-in. Imported as a
 * type only, and by the tests of `workspace.ts` and `early-typing.ts`, which
 * need the same disk.
 */
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { onTestFinished, vi } from "vitest";
import { listStashed, type StashedNote } from "./stash";

/** Put `value` where `name` was on `on`, and put the original back after the test. */
const replaceProperty = (on: object, name: string, value: unknown) => {
  const real = Object.getOwnPropertyDescriptor(on, name);
  Object.defineProperty(on, name, { configurable: true, writable: true, value });
  onTestFinished(() => {
    if (real) Object.defineProperty(on, name, real);
    else delete (on as Record<string, unknown>)[name];
  });
};

/**
 * An empty disk, and the module as a page that has just loaded has it: what
 * it remembers -- the open database, its lock -- is forgotten between tests.
 */
export const freshAside = async ({ indexedDB = true, livePages = [] as string[] } = {}) => {
  localStorage.clear();
  replaceProperty(globalThis, "indexedDB", indexedDB ? new IDBFactory() : undefined);
  replaceProperty(globalThis, "IDBKeyRange", IDBKeyRange);
  replaceProperty(navigator, "locks", {
    request: async () => undefined,
    query: async () => ({ held: livePages.map((page) => ({ name: `wsfs:aside:${page}` })), pending: [] }),
  });
  vi.resetModules();
  return import("./aside");
};

/** Leave a note as another page would have. */
export const leaveNote = async (page: string, note: StashedNote, workspace = "WS-1") => {
  const request = indexedDB.open("wsfs:aside", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("notes", { keyPath: "key" });
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const transaction = database.transaction("notes", "readwrite");
  transaction
    .objectStore("notes")
    .put({ key: `${workspace}:${note.entry}:${page}`, keptUnder: workspace, session: page, note: { ...note, session: page } });
  await new Promise((resolve) => (transaction.oncomplete = resolve));
  database.close();
};

/** How many notes the disk holds, whoever left them. */
export const listNotes = async () => {
  const request = indexedDB.open("wsfs:aside", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("notes", { keyPath: "key" });
  const database = await new Promise<IDBDatabase>((resolve) => (request.onsuccess = () => resolve(request.result)));
  const count = database.transaction("notes").objectStore("notes").count();
  const counted = await new Promise<number>((resolve) => (count.onsuccess = () => resolve(count.result)));
  database.close();
  return counted;
};

/** Do `work` as a page loaded after this one: its modules start afresh, on the same disk. */
export const onAnotherPage = async <T>(work: () => Promise<T>): Promise<T> => {
  vi.resetModules();
  return work();
};

const note = (text: string): StashedNote => ({ entry: "MAIN", basis: "V-1", text, base: "", at: Date.now() });

/** This page's note, one from a tab still open, one from a page that died, and another workspace's. */
export const ownAndOthersNotes = async () => {
  const aside = await freshAside({ livePages: ["OPEN-TAB"] });
  await aside.setAside("WS-1", note("typed here"));
  await leaveNote("OPEN-TAB", note("typed in the other tab"));
  await leaveNote("CRASHED", note("typed, then the browser crashed"));
  await leaveNote("CRASHED", note("somebody else's"), "WS-2");
  const listed = (await aside.listAside("WS-1")).map(({ text }) => text);
  await aside.takeBack("WS-1", "MAIN", "CRASHED");
  const afterTakingBack = (await aside.listAside("WS-1")).map(({ text }) => text);
  return { listed, afterTakingBack };
};

/** A browser with no IndexedDB at all. */
export const withoutIndexedDB = async () => {
  const aside = await freshAside({ indexedDB: false });
  await aside.setAside("WS-1", note("typed"));
  return { stashed: listStashed("WS-1").map(({ text }) => text), listed: await aside.listAside("WS-1") };
};
