/**
 * Runs that have not ended yet, kept on this machine as they go: what each
 * has printed so far, so that a page closed while a program runs still
 * leaves its output on record.
 *
 * A run is recorded when it ends (`recording.ts`). Until then its output is
 * only on this page, and a page can go at any moment. So the record it would
 * make if the page went now is written down every few seconds, in
 * `localStorage` for the reason `wsfs/stash.ts` gives. The page sends it once
 * itself as it goes, and whatever page next opens the workspace here sends
 * what is still written down. Both use the run's own transaction, so the
 * server keeps one record however many arrive.
 *
 * WHOSE PAGE IS STILL THERE is asked of the browser: a run holds a Web Lock,
 * which a page that goes gives up by itself. A second tab opening the
 * workspace leaves the runs of the first alone.
 *
 * LOST ALL THE SAME: what a page that is killed had printed since the last
 * note (`NOTE_EVERY_MS`), and all of it if nobody opens the workspace in that
 * browser again, or not before newer runs have taken its place (`NOTES_LIMIT`).
 */
import type { Output } from "../kernels/python";
import { mint, type Workspace } from "../wsfs";
import type { Id } from "./tree-model";

/** How often what a run has printed is looked at: how finely its output is timed. */
const LOOK_EVERY_MS = 1_000;

/** How often it is written down, when it has printed anything since. */
const NOTE_EVERY_MS = 5_000;

/**
 * The most of one run a note holds, from the end of its output. `localStorage`
 * is a few megabytes for the whole origin, and the last of what somebody typed
 * goes there too (`wsfs/stash.ts`).
 */
const NOTE_LIMIT = 200_000;

/**
 * The most the notes of all runs hold together, in every workspace. One is
 * only taken away when its own workspace is opened here again, which may be
 * never, and typing has to fit beside them.
 */
const NOTES_LIMIT = 1_000_000;

/** The most a page sends as it goes: 64KB is all it has, and typing goes first (`leaving.ts`). */
const SEND_LIMIT = 30_000;

/** A run as it would be recorded if its page went now. */
type Note = { entry: Id; snapshot: string; transaction: string; outputs: unknown[]; ok: boolean };

const PREFIX = "wsfs:run:";
const toKey = (keptUnder: Id, transaction: string) => `${PREFIX}${keptUnder}:${transaction}`;

const says = (text: string) => ({ output_type: "stream", name: "stderr", text });

/** What stands at the end of a run whose page went before it ended. */
export const PAGE_CLOSED = "\n[The page was closed while this was running.]";

/** As much of the end of `outputs` as fits in `limit` characters, and how many were left out. */
const lastOf = (outputs: readonly unknown[], limit: number) => {
  let from = outputs.length;
  for (let size = 0; from > 0; from -= 1) {
    size += JSON.stringify(outputs[from - 1])?.length ?? 0;
    if (size > limit) break;
  }
  return from === 0 ? [...outputs] : [says(`[${from} earlier outputs were not kept.]\n`), ...outputs.slice(from)];
};

type Locks = Pick<LockManager, "request">;
const findLocks = (): Locks | undefined => globalThis.navigator?.locks;

const findStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    // Reading the property itself throws where site data is blocked.
    return undefined;
  }
};

/** Take the oldest notes away until one of `size` characters fits with the others in `NOTES_LIMIT`. */
const makeRoom = (storage: Storage, key: string, size: number) => {
  const others = Object.keys(storage).filter((other) => other.startsWith(PREFIX) && other !== key);
  // The oldest last: a transaction begins with the time it was made at.
  others.sort((a, b) => (a.slice(a.lastIndexOf(":")) < b.slice(b.lastIndexOf(":")) ? 1 : -1));
  let total = size;
  for (const other of others) {
    total += storage.getItem(other)?.length ?? 0;
    if (total > NOTES_LIMIT) storage.removeItem(other);
  }
};

export type GoingRuns = {
  /** A run that has just started, over what it has printed so far. */
  begin: (run: { entry: Id; snapshot: string; outputs: () => readonly Output.Specific[] }) => {
    /** What it is recorded as, however it ends. */
    transaction: string;
    /**
     * It has ended: everything it printed, each output that was the first in
     * its second with `at`, the milliseconds since the run began.
     */
    end: (ok: boolean) => unknown[];
    /** The server has it, or never will: nothing more to keep. */
    forget: () => void;
  };
  /** The page is going: every run is written down, and sent once. */
  leave: () => void;
};

/** The runs of one open workspace. `leave` is the caller's to call. */
export const createGoingRuns = (
  workspace: Pick<Workspace, "keptUnder" | "recordExecution">,
  { storage = findStorage(), locks = findLocks() }: { storage?: Storage; locks?: Locks } = {},
): GoingRuns => {
  const going = new Map<string, { note: (limit: number) => Note; stop: () => void }>();

  const write = (one: Note) => {
    try {
      if (storage === undefined) return;
      const key = toKey(workspace.keptUnder, one.transaction);
      const said = JSON.stringify(one);
      makeRoom(storage, key, said.length);
      storage.setItem(key, said);
    } catch {
      /* Full, forbidden, or not something JSON can say. The run is still recorded when it ends. */
    }
  };

  return {
    begin: ({ entry, snapshot, outputs }) => {
      const transaction = mint();
      const startedAt = Date.now();
      /** Milliseconds since the start, by the first output seen then. */
      const times = new Map<number, number>();
      let seen = 0;
      let notedAt = -Infinity;
      let ended: { outputs: unknown[]; ok: boolean } | undefined;

      const timed = () => outputs().map((one, i) => (times.has(i) ? { ...one, at: times.get(i) } : one));
      const note = (limit: number): Note => ({
        entry,
        snapshot,
        transaction,
        outputs: ended ? lastOf(ended.outputs, limit) : [...lastOf(timed(), limit), says(PAGE_CLOSED)],
        ok: ended?.ok ?? false,
      });

      const look = () => {
        const { length } = outputs();
        if (length > seen) times.set(seen, Date.now() - startedAt);
        const isNew = length > seen;
        seen = length;
        return isNew;
      };
      let unwritten = false;
      const timer = setInterval(() => {
        unwritten = look() || unwritten;
        if (!unwritten || Date.now() - notedAt < NOTE_EVERY_MS) return;
        unwritten = false;
        notedAt = Date.now();
        write(note(NOTE_LIMIT));
      }, LOOK_EVERY_MS);

      let gone = () => {};
      void locks?.request(toKey(workspace.keptUnder, transaction), () => new Promise<void>((resolve) => (gone = resolve)));

      /* At once, with nothing printed: that it was started is worth keeping too. */
      write(note(NOTE_LIMIT));
      const stop = () => {
        clearInterval(timer);
        going.delete(transaction);
        gone();
      };
      going.set(transaction, { note, stop });

      return {
        transaction,
        end: (ok) => {
          clearInterval(timer);
          if (Date.now() - startedAt > LOOK_EVERY_MS) look();
          ended = { outputs: timed(), ok };
          write(note(NOTE_LIMIT));
          return ended.outputs;
        },
        forget: () => {
          stop();
          try {
            storage?.removeItem(toKey(workspace.keptUnder, transaction));
          } catch {
            /* It is replayed, and the server has it already. */
          }
        },
      };
    },

    leave: () => {
      for (const { note, stop } of [...going.values()]) {
        write(note(NOTE_LIMIT));
        const { entry, snapshot, outputs, ok, transaction } = note(SEND_LIMIT);
        void workspace
          .recordExecution(entry, snapshot, outputs, ok, { transaction, leaving: true })
          .settled.catch(() => undefined);
        stop();
      }
    },
  };
};

/** Record the runs that pages which are gone left written down here. */
export const recoverRuns = async (
  workspace: Pick<Workspace, "keptUnder" | "recordExecution">,
  { storage = findStorage(), locks = findLocks() }: { storage?: Storage; locks?: Locks } = {},
): Promise<void> => {
  const recover = async (key: string) => {
    try {
      const { entry, snapshot, transaction, outputs, ok } = JSON.parse(storage?.getItem(key) ?? "") as Note;
      /* Answered either way: a refusal is about a snapshot the server never had, and asking again changes nothing. */
      await workspace.recordExecution(entry, snapshot, outputs, ok, { transaction }).settled;
    } catch (reason) {
      if (!(reason instanceof SyntaxError || reason instanceof TypeError)) return;
    }
    storage?.removeItem(key);
  };
  const keys = Object.keys(storage ?? {}).filter((key) => key.startsWith(toKey(workspace.keptUnder, "")));
  await Promise.all(
    keys.map((key) =>
      locks
        ? locks.request(key, { ifAvailable: true }, (lock) => (lock === null ? undefined : recover(key)))
        : recover(key),
    ),
  );
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `going-runs.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { closeOnManyLoudPrograms, closeWhileRunning, endWell, killWhileRunning, openAnotherTab, printTooMuch } from "./going-runs.harness";

declare namespace createGoingRuns {
  /**
   * Closed with 16 lines printed: sent once as the page goes, and again by the
   * next visit under the same transaction, which the server keeps once.
   */
  export type Closed = Expect<
    Invoke<typeof closeWhileRunning, []>,
    "=",
    {
      sent: [
        {
          transaction: 0;
          ok: false;
          leaving: true;
          printed: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 \n[The page was closed while this was running.]";
          at: [1000, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null];
        },
      ];
      onTheNextVisit: [
        {
          transaction: 0;
          ok: false;
          leaving: false;
          printed: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 \n[The page was closed while this was running.]";
          at: [1000, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null, null];
        },
      ];
      notesLeft: 0;
    }
  >;

  /** Each output that was the first in its second says when; the last ones too, seen as it ends. */
  export type Ended = Expect<
    Invoke<typeof endWell, []>,
    "=",
    {
      outputs: [["1 ", 1000], ["2 ", null], ["3 ", 2000], ["4 ", null], ["5 ", 2500], ["6 ", null]];
      notes: [true];
      notesLeft: 0;
    }
  >;

  /** A note stays small however much is printed, and keeps the end of it. */
  export type Long = Expect<Invoke<typeof printTooMuch, []>, "=", { isSmall: true; saysSo: true; endsWithTheLast: true }>;

  /** Notes in workspaces nobody comes back to leave room for what somebody types. The oldest go. */
  export type LeavesRoomForTyping = Expect<
    Invoke<typeof closeOnManyLoudPrograms, [workspaces: 40]>,
    "=",
    { typing: ["typed last"]; hasTheLastRun: true }
  >;
}

declare namespace recoverRuns {
  /** A page killed without a word leaves its last note; one killed at once, that the run was started. */
  export type Killed = Table<
    typeof killWhileRunning,
    [
      [args: [ms: 7_500], expected: { printed: ["1 2 3 4 5 6 \n[The page was closed while this was running.]"]; notesLeft: 0 }],
      [args: [ms: 500], expected: { printed: ["\n[The page was closed while this was running.]"]; notesLeft: 0 }],
    ]
  >;

  /** The runs of a page that is still open are left to it. */
  export type StillOpen = Expect<Invoke<typeof openAnotherTab, []>, "=", { recorded: 0; notesLeft: 1 }>;
}
