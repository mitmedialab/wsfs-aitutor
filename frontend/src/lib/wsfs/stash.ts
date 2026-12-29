/**
 * What a page had still to save as it went, written down where writing it down
 * cannot fail.
 *
 * WHY NOT THE OUTBOX, which is the durable queue everything else uses. The
 * outbox is IndexedDB, and IndexedDB is asynchronous: a document being torn
 * down stops at any of its turns, and the browser makes no promise to finish.
 * `localStorage` is the one store that is synchronous by specification, so it
 * is the only one that can be trusted from a `pagehide` handler, which may
 * never get a second turn.
 *
 * It is small (a few megabytes for the whole origin), and blocks the page while
 * it writes: a last-resort note, not a file system.
 *
 * NOTHING HERE THROWS. Storage can be full, disabled by a policy, or absent in
 * a private window, and none of those are worth failing a page over.
 */
import type { Id, Save, Write } from "./contract";

/** What was on screen in a file and in no answered save, as the page went. */
export type StashedSave = {
  entry: Id;
  /** The save sent as the page went, or the draft of a file that is no text any more. Sent again, it is taken once. */
  save: Save | Write;
  /** When it was taken, so that one that never can be sent doesn't stay for ever. */
  at: number;
  /** Which page load took it (`identity.ts`). */
  session: string;
};

const PREFIX = "wsfs:save:";
/** One for each page and file: one page's update doesn't have what another's does. */
const toKey = (keptUnder: Id, { entry, session }: Pick<StashedSave, "entry" | "session">) =>
  `${PREFIX}${keptUnder}:${entry}:${session}`;

/** How long a note that can't be acted on is kept. */
export const STALE_MS = 14 * 24 * 60 * 60 * 1000;

const store = (): Storage | undefined => {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // Reading the property itself throws where site data is blocked.
    return undefined;
  }
};

/** Writes the note. Synchronous, and quiet about every way it can fail. */
export const stash = (keptUnder: Id, note: StashedSave): void => {
  try {
    store()?.setItem(toKey(keptUnder, note), JSON.stringify(note));
  } catch {
    /* Full, forbidden, or absent. Nothing here is worth a thrown page. */
  }
};

/** Drops the note, once the server has it. */
export const forget = (keptUnder: Id, note: StashedSave): void => {
  try {
    store()?.removeItem(toKey(keptUnder, note));
  } catch {
    /* As above. */
  }
};

/** Every note left for this workspace, newest first. What can't be read is dropped. */
export const listStashed = (keptUnder: Id): StashedSave[] => {
  const storage = store();
  if (!storage) return [];
  const notes: StashedSave[] = [];
  try {
    // The keys first, in full: `removeItem` renumbers what is left.
    const keys = Array.from({ length: storage.length }, (_, at) => storage.key(at)!);
    for (const key of keys) {
      if (!key.startsWith(`${PREFIX}${keptUnder}:`)) continue;
      try {
        const note = JSON.parse(storage.getItem(key)!) as StashedSave;
        if (typeof note.entry !== "string" || !["save", "write"].includes(note.save?.op)) throw new TypeError("not a note");
        notes.push(note);
      } catch {
        storage.removeItem(key);
      }
    }
  } catch {
    return notes;
  }
  return notes.sort((left, right) => right.at - left.at);
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { noStorage, readBesideMalformedRows, roundTrip } from "./stash.harness";

declare namespace listStashed {
  /**
   * Read back newest first, one for each page that left one, scoped to its
   * workspace, and gone once somebody takes responsibility. The whole save is
   * in it, its text to the letter, so that it can be sent as it was.
   */
  export type RoundTrip = Expect<
    Invoke<typeof roundTrip, []>,
    "=",
    {
      mine: ["E-2 page 2", "E-1 page 2", "E-1 page 1"];
      oldest: {
        op: "save";
        transaction: "T-1";
        id: "E-1";
        document: "D-1";
        content_version: "V-1";
        content: "typed\r\n\t\u{1F642}";
        update: "Bwg=";
        origin: "typing";
      };
      theirs: 1;
      afterForget: ["E-2 page 2", "E-1 page 1"];
    }
  >;

  /** A row that can't be read is dropped, and every good one among them is found. */
  export type MalformedRows = Expect<
    Invoke<typeof readBesideMalformedRows, []>,
    "=",
    { found: ["E-4", "E-2"]; rowsLeft: 2 }
  >;

  /** storage absent, or refusing (a private window, a policy, a full disk): nothing thrown */
  export type NoStorage = Expect<Invoke<typeof noStorage, []>, "=", { notes: []; hasThrown: false }>;
}
