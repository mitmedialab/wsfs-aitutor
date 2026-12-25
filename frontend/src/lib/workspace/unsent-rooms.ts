/**
 * What an earlier visit typed and never got out, put into its files' rooms
 * before its saves are sent again.
 *
 * A page that lost its connection and was closed leaves its typing twice: in
 * this machine's copy of the room, and as saves in the outbox. `connect`
 * sends the saves, and the server then finds files ahead of their rooms, and
 * brings the rooms to the files' text in characters of its own. When a file is
 * opened, this machine's copy brings the characters that were typed beside
 * them, and the file says all of it twice. So the rooms are given the copies
 * first: they merge once, however many ways they arrive.
 *
 * `Room.handOverWhatWasKept` does the same for one file as it is opened.
 * COLLABORATION.md, "When the service loses something", has the whole story.
 */
import * as Y from "yjs";
import type { Transaction } from "../wsfs/contract";
import type { RestoredOutbox } from "../wsfs/kept";
import type { Workspace } from "../wsfs/types";
import type { Host, Persist } from "./room-types";
import type { Rooms } from "./rooms";

/** A file whose room made a save that no server has answered, and the last of those saves. */
export type UnsentStore = { entry: string; transaction: Transaction };

type Queued = { id?: string; shared?: boolean; draft?: boolean; transaction: Transaction };

/** Each file with a queued write that nobody has answered and `isOne`, and the last of those. */
const lastUnsent = ({ entries, answeredTransactions }: RestoredOutbox, isOne: (write: Queued) => boolean): UnsentStore[] => {
  const answered = new Set<string>(answeredTransactions);
  const last = new Map<string, Transaction>();
  for (const { request } of entries) {
    const write = request as Queued;
    if (write.id !== undefined && isOne(write) && !answered.has(write.transaction)) last.set(write.id, write.transaction);
  }
  return [...last].map(([entry, transaction]) => ({ entry, transaction }));
};

/** The files with such saves. Asked before `connect`, which sends them. */
export const lastUnsentStores = (outbox: RestoredOutbox): UnsentStore[] =>
  lastUnsent(outbox, ({ shared }) => shared === true);

/**
 * Those files, and the ones with drafts: a room that was behind its file kept
 * what was typed as drafts, and a draft puts nothing into the file. Without
 * this it stayed in this machine's copy until its author opened the file again.
 */
export const lastUnsentTyping = (outbox: RestoredOutbox): UnsentStore[] =>
  lastUnsent(outbox, ({ shared, draft }) => shared === true || draft === true);

/**
 * Give the host this machine's copy of every room the outbox still has saves
 * of. Awaited before `connect`; never rejects, and never takes longer than
 * `patienceMs`, because a workspace that does not open is worse than a line
 * that is there twice.
 *
 * Answers the files this machine has no copy of, whose saves are all there is
 * of that typing: after a change of service the rooms are new ones, and the
 * copy of an old one is never read. See `keptInHistoryOnly`. A file with
 * drafts alone is not one: what is typed before a room opens has a note too.
 */
export const handOverUnsent = async (
  outbox: RestoredOutbox,
  { persist, handOver, patienceMs = 5_000 }: { persist: Persist; handOver: Host["handOver"]; patienceMs?: number },
): Promise<UnsentStore[]> => {
  const stores = new Map(lastUnsentStores(outbox).map((store) => [store.entry, store]));
  const withoutCopy: UnsentStore[] = [];
  const give = async ({ entry }: UnsentStore) => {
    const store = stores.get(entry);
    const doc = new Y.Doc();
    const { whenLoaded, stop } = persist(entry, doc);
    try {
      await whenLoaded;
      if (Y.encodeStateVector(doc).length > 1) await handOver(entry, Y.encodeStateAsUpdate(doc));
      else if (store) withoutCopy.push(store);
    } finally {
      await stop();
      doc.destroy();
    }
  };
  const all = Promise.allSettled(lastUnsentTyping(outbox).map(give));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise((resolve) => (timer = setTimeout(resolve, patienceMs)))]);
  clearTimeout(timer);
  return withoutCopy;
};

/** How long `storeWhatRoomsHold` tries to open one room, and stays in it, in ms, and how often it looks. */
const STAYS_MS = 60_000;
const LOOKS_EVERY_MS = 500;

/**
 * See that the files those writes were of say what their rooms do.
 *
 * A save that waited was made before whatever others stored meanwhile, and it
 * lands over that: the room has both, and the file only what was typed here,
 * until somebody next opens it. That is what the tutor reads and what is
 * handed in. So the page that sent such a save opens each file's room for a
 * moment, which stores what the file lacks (`Rooms.open`, `RoomStore`), and
 * puts it down again. One at a time, and never rejects. A draft is in no file
 * at all until this.
 *
 * `rooms` are for this alone, and are put away after: a file that is also open
 * on this page has a room of its own there, as in a second tab.
 */
export const storeWhatRoomsHold = async (
  stores: UnsentStore[],
  rooms: Rooms,
  { staysMs = STAYS_MS, opensWithinMs = staysMs }: { staysMs?: number; opensWithinMs?: number } = {},
): Promise<void> => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, LOOKS_EVERY_MS));
  for (const { entry, transaction } of stores) {
    const opensBy = Date.now() + opensWithinMs;
    try {
      await rooms.workspace.answered(transaction, opensWithinMs);
      if (rooms.gone) break;
      const room = await rooms.openWhenItCan(entry, () => Date.now() < opensBy);
      const until = Date.now() + staysMs;
      const isStaying = () => !rooms.gone && Date.now() < until;
      while (room && isStaying() && (!room.speaks || (await room.isUnstored()))) await pause();
      await rooms.close(entry);
    } catch (reason) {
      console.warn(`could not see that ${entry} says what its room does`, reason);
    }
  }
  await rooms.dispose();
};

/**
 * The outbox, with the saves an earlier generation's rooms made (`isOfOldRoom`)
 * sent as what they now are: written by nobody's room. Said to be the room's
 * own, the server would believe that the file's new room holds them. Where the
 * service still had a room from an earlier time on it, that room's text then
 * passed for typing nobody had stored, and was put beside the file's.
 */
export const withOldRoomsSaves = async (
  outbox: RestoredOutbox,
  isOfOldRoom: (entry: string) => Promise<boolean>,
): Promise<RestoredOutbox> => {
  const old = new Set<string>();
  await Promise.all(
    lastUnsentStores(outbox).map(async ({ entry }) => {
      if (await isOfOldRoom(entry)) old.add(entry);
    }),
  );
  const entries = outbox.entries.map((one) => {
    const { id, shared } = one.request as { id?: string; shared?: boolean };
    return shared && id !== undefined && old.has(id) ? { ...one, request: { ...one.request, shared: false } } : one;
  });
  return { ...outbox, entries: entries as RestoredOutbox["entries"] };
};

/**
 * Of these saves, the ones the server took into their file's history and not
 * into the file, somebody else having written it since: how many files hold
 * words that are on nobody's screen, for the person to be told. Asked right
 * after `connect`, which sends the saves. Never rejects.
 */
export const keptInHistoryOnly = async (
  stores: UnsentStore[],
  client: Pick<Workspace, "answered" | "at" | "entries" | "history">,
  patienceMs = 60_000,
): Promise<number> => {
  const isOnlyThere = async ({ entry, transaction }: UnsentStore) => {
    const read = async (version: Transaction) => {
      const said = await client.at(entry, version);
      return said.kind === "text" ? said.text : undefined;
    };
    const typed = await read(transaction);
    await client.answered(transaction, patienceMs);
    const { versions } = await client.history(entry);
    if (versions.find((version) => version.transaction === transaction)?.standing !== "refused") return false;
    const now = client.entries().get(entry)?.content_version;
    return now == null || (await read(now)) !== typed;
  };
  const found = await Promise.all(stores.map((store) => isOnlyThere(store).catch(() => false)));
  return found.filter(Boolean).length;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `unsent-rooms.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { comeBackTo, comeBackToOthersWork, savesFromBeforeTheChange, savesOfAnOldRoom } from "./unsent-rooms.harness";

declare namespace handOverUnsent {
  /**
   * Each file with an unanswered save of its room is handed over once, as this
   * machine has it: not one that was answered, one written outside a room, or
   * one there is no copy of. A host that refuses, or never answers, is waited
   * for no longer than that.
   *
   * Drafts too: a room that was behind its file keeps what is typed as one,
   * and the copy has it. A file with drafts and no copy has nothing lost to
   * tell of: it was typed before the room opened, and a note has it.
   */
  export type ComingBack = Table<
    typeof comeBackTo,
    [
      [args: [{ unsent: ["A", "A", "B"]; copies: { A: "typed offline"; B: "and here" } }], expected: { given: { A: "typed offline"; B: "and here" }; stopped: 2; withoutCopy: []; seenTo: ["A-1", "B-2"] }],
      [args: [{ unsent: ["A"]; answered: ["A"]; copies: { A: "typed offline" } }], expected: { given: {}; stopped: 0; withoutCopy: []; seenTo: [] }],
      [args: [{ unsent: ["A"]; shared: false; copies: { A: "typed offline" } }], expected: { given: {}; stopped: 0; withoutCopy: []; seenTo: [] }],
      [args: [{ unsent: ["A", "A"]; copies: {} }], expected: { given: {}; stopped: 1; withoutCopy: ["A-1"]; seenTo: ["A-1"] }],
      [args: [{ unsent: ["A"]; copies: {} }], expected: { given: {}; stopped: 1; withoutCopy: ["A-0"]; seenTo: ["A-0"] }],
      [args: [{ unsent: ["A", "B"]; copies: { A: "refused"; B: "and here" } }], expected: { given: { B: "and here" }; stopped: 2; withoutCopy: []; seenTo: ["A-0", "B-1"] }],
      [args: [{ unsent: ["A"]; copies: { A: "unanswered" } }], expected: { given: {}; stopped: 0; withoutCopy: []; seenTo: ["A-0"] }],
      [args: [{ unsent: ["A", "A"]; shared: false; draft: true; copies: { A: "typed offline" } }], expected: { given: { A: "typed offline" }; stopped: 1; withoutCopy: []; seenTo: ["A-1"] }],
      [args: [{ unsent: ["A"]; shared: false; draft: true; copies: {} }], expected: { given: {}; stopped: 1; withoutCopy: []; seenTo: ["A-0"] }],
    ]
  >;
}

declare namespace storeWhatRoomsHold {
  /**
   * The save this visit sent again has landed without what others stored
   * meanwhile, which the room holds: the file is stored whole, once, and the
   * room is left. A file that says what its room does is left alone, and a
   * room that never opens keeps nobody waiting for the next file.
   */
  export type ComingBackToOthersWork = Table<
    typeof comeBackToOthersWork,
    [
      [args: [{ A: { file: "mine\n"; room: "theirs\nmine\n" } }], expected: { files: { A: "theirs\nmine\n" }; stores: 1; stillJoined: 0 }],
      [args: [{ A: { file: "mine\n"; room: "mine\n" } }], expected: { files: { A: "mine\n" }; stores: 0; stillJoined: 0 }],
      [
        args: [{ A: { file: "a\n"; room: null }; B: { file: "mine\n"; room: "theirs\nmine\n" } }],
        expected: { files: { A: "a\n"; B: "theirs\nmine\n" }; stores: 1; stillJoined: 0 },
      ],
    ]
  >;
}

declare namespace withOldRoomsSaves {
  /** Every save of the file whose room was an older one, and no other file's. */
  export type BeforeTheChange = Expect<
    Invoke<typeof savesFromBeforeTheChange, []>,
    "=",
    ["A-1 false", "B-1 true", "A-2 false"]
  >;
}

declare namespace keptInHistoryOnly {
  /**
   * Told of: what the server refused, unless the file says the same by now.
   * Not of what it took, or of what it could not be asked about.
   */
  export type SavesOfAnOldRoom = Table<
    typeof savesOfAnOldRoom,
    [
      [args: [{ standing: "refused"; typed: "mine"; now: "theirs" }], expected: 1],
      [args: [{ standing: "refused"; typed: "the same"; now: "the same" }], expected: 0],
      [args: [{ standing: "applied"; typed: "mine"; now: "mine, and more" }], expected: 0],
      [args: [{ standing: "unanswered"; typed: "mine"; now: "theirs" }], expected: 0],
    ]
  >;
}
