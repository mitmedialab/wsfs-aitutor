/**
 * Text typed into a file whose room has not opened, on this computer's disk.
 *
 * Until a room opens, typing is in the editor's model and nowhere else: not
 * in the room, not in this machine's copy of it (`collaborator.ts`), and not
 * in the outbox, because written as the file's text it would reach the room a
 * second time when the room did open. While Y-Sweet was away that was every
 * character for as long as it was away, and a browser that crashed took them.
 *
 * So it is written here on the typing timer, as a note like the one a page
 * leaves as it goes (`stash.ts`), and taken back out when the room has it.
 * What a page left behind when it died is acted on by the next one
 * (`Workspace.recover`).
 *
 * NOT `localStorage`, where the leaving page's note goes. That store answers
 * at once, but Chromium writes it to the disk seconds later, and minutes
 * later once a page has written it often: right for a page that is closing
 * properly, no use to one that is killed.
 *
 * A DATABASE OF ITS OWN rather than a store in the outbox's. Adding a store
 * is a change of version, and a page still open on the older one would keep
 * every new tab from opening its queue.
 *
 * NOTHING HERE REJECTS, and nothing waits longer than `PATIENCE_MS`: a
 * browser with no IndexedDB, or one that never answers, is a browser where
 * the note goes to `localStorage` instead.
 */
import type { Id } from "./contract";
import { session } from "./identity";
import { forget, listStashed, stash, type StashedNote } from "./stash";

const DATABASE = "wsfs:aside";
const NOTES = "notes";

/** How long to wait on IndexedDB before going on without it. */
const PATIENCE_MS = 2_000;

/** One page's note about one file: two tabs on a file keep one each. */
type Row = { key: string; keptUnder: Id; session: string; note: StashedNote };

const toKey = (keptUnder: Id, entry: Id, page: string) => `${keptUnder}:${entry}:${page}`;

const promisify = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const within = <T>(work: Promise<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("IndexedDB did not answer")), PATIENCE_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

let database: Promise<IDBDatabase> | undefined;

const open = (): Promise<IDBDatabase> => {
  const opening = (async () => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(NOTES, { keyPath: "key" });
    const opened = await promisify(request);
    // Closed under this page (cleared site data, another tab): opened afresh next time.
    const letGo = () => {
      if (database === opening) database = undefined;
    };
    opened.onclose = letGo;
    opened.onversionchange = () => (opened.close(), letGo());
    return opened;
  })();
  return opening;
};

const inStore = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
  try {
    const opened = await within((database ??= open()));
    return await within(promisify(work(opened.transaction(NOTES, mode).objectStore(NOTES))));
  } catch (reason) {
    database = undefined;
    throw reason;
  }
};

/**
 * WHICH PAGES ARE STILL HERE. Two tabs on one file each have a note, and the
 * note of a tab that is open is that tab's to act on: it will carry its text
 * into the room itself, and put in by another it would be there twice. A lock
 * is the one claim a browser lets go of however a page ends, a crash included.
 */
const lockName = (page: string) => `${DATABASE}:${page}`;

let isClaimed = false;
const claim = () => {
  if (isClaimed) return;
  isClaimed = true;
  void navigator.locks?.request(lockName(session), () => new Promise(() => {}))?.catch(() => undefined);
};

const livePages = async (): Promise<Set<string>> => {
  const held = (await navigator.locks?.query?.().catch(() => undefined))?.held ?? [];
  return new Set(held.map(({ name }) => name ?? ""));
};

/** Write down `note`, in place of this page's last one about the same file. */
export const setAside = async (keptUnder: Id, note: StashedNote): Promise<void> => {
  claim();
  const row: Row = { key: toKey(keptUnder, note.entry, session), keptUnder, session, note: { ...note, session } };
  try {
    await inStore("readwrite", (store) => store.put(row));
  } catch {
    stash(keptUnder, row.note);
  }
};

/** Take a page's note about one file back out: its text is somewhere better. */
export const takeBack = async (keptUnder: Id, entry: Id, page: string = session): Promise<void> => {
  await inStore("readwrite", (store) => store.delete(toKey(keptUnder, entry, page))).catch(() => undefined);
  if (listStashed(keptUnder).some((note) => note.entry === entry && note.session === page)) forget(keptUnder, entry);
};

/** What pages that are gone left about this workspace's files. */
export const listAside = async (keptUnder: Id): Promise<StashedNote[]> => {
  try {
    const rows = (await inStore("readonly", (store) => store.getAll())) as Row[];
    const live = await livePages();
    return rows
      .filter((row) => row.keptUnder === keptUnder && row.session !== session && !live.has(lockName(row.session)))
      .map((row) => row.note);
  } catch {
    return [];
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { ownAndOthersNotes, withoutIndexedDB } from "./aside.harness";

declare namespace listAside {
  /**
   * What is offered is what a page that is GONE left. A tab still open keeps
   * its own note to itself, and so does this one: each will carry its text
   * into the room, and put in by somebody else it would be there twice.
   */
  export type GonePagesOnly = Expect<
    Invoke<typeof ownAndOthersNotes, []>,
    "=",
    { listed: ["typed, then the browser crashed"]; afterTakingBack: [] }
  >;
}

declare namespace setAside {
  /** With no IndexedDB the note goes where a closing page's does, and nothing throws. */
  export type NoIndexedDB = Expect<
    Invoke<typeof withoutIndexedDB, []>,
    "=",
    { stashed: ["typed"]; listed: [] }
  >;
}
