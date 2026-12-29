/**
 * Making room for work that has not been sent, and saying so when there is
 * none to make.
 *
 * THE CEILING ON THIS IS LOW, and that has to be said before the mechanism.
 * If somebody is offline with a lot of genuinely unsent work, NONE OF IT IS
 * DISCARDABLE -- that is what the outbox is for. What a sweep can free is
 * garbage. When the answer is "nothing can be freed", that is not a failure
 * of the sweep, it is the true answer, and the person needs to hear it as an
 * instruction rather than as an apology.
 *
 * So this is two things, and the verdict is the more important one.
 *
 * WHAT IT COLLECTS. Payloads that no queued row names, in any workspace. Bytes are
 * written with the row that names them, and go with the last one that does
 * (`indexed.ts`), so there are none unless an earlier version of the app, which
 * wrote the two apart, left them.
 *
 * WHAT IT DOES NOT TOUCH, and why:
 *
 *   - Rows in `answers`. They are three ids each. Dropping them would cost
 *     the accuracy of `unsettled` to save almost nothing.
 *   - Yjs documents. Compacting one means enumerating databases this module
 *     did not create, which `indexedDB.databases()` does not offer in every
 *     browser this is tested in, and rewriting a store another tab may hold
 *     open. Worth doing, not worth doing blind.
 *   - Anything a queued row names. That is the work.
 *
 * DELETE-ONLY, throughout. Writing to a full disk is what failed in the first
 * place, so a pass that recorded its own progress could fail at exactly the
 * moment it is needed.
 */
import type { Digest } from "./bytes";
import type { Id } from "./contract";
import { collectDigests } from "./kept";
import type { Entry } from "./outbox";

/** Where a pass got to, and what it found. */
export type Reclamation =
  | { phase: "idle" }
  | { phase: "sweeping" }
  /** There was nothing to do: usage is under target. */
  | { phase: "clear" }
  /** There was, and now there is not. */
  | { phase: "freed"; freedBytes: number }
  /**
   * Everything discardable is gone and the store is still nearly full.
   *
   * What is left is work that has not been sent, so the only thing that frees
   * it is sending it. `workspaces` is where it is, for a consumer that can
   * offer to go there and let it drain.
   */
  | { phase: "short"; heldBytes: number; workspaces: Id[] };

/** A payload names its workspace as well as its digest: the store is scoped. */
export type Payload = { workspace: Id; digest: Digest; size: number };
type Row = { workspace: Id; entry: Entry };

/** Stored payloads, by whether a queued row names them. */
type Found = { garbage: Payload[]; named: Payload[] };

/** What one pass needs from the store, and nothing else. */
export type Sweepable = {
  /**
   * Hand `split` every stored payload and every queued row, across every workspace this
   * origin holds, and delete what it calls garbage: in ONE transaction, so that no row
   * another tab writes comes in between. Nothing else is ever deleted.
   */
  sweepBytes: (split: (payloads: Payload[], rows: Row[]) => Found) => Promise<Found>;
};

/** How full the browser says this origin is, or `undefined` if it will not say. */
export type Headroom = { usage: number; quota: number } | undefined;

/**
 * Above this share of the quota, a pass is worth making.
 *
 * Below it there is nothing to say: a store with room in it is not a problem
 * even when it holds garbage, and sweeping on every write would cost more
 * than the space it recovered.
 */
export const CROWDED_SHARE = 0.85;

/** Whether the origin is more than {@link CROWDED_SHARE} full. False when the browser will not say. */
export const isCrowded = (room: Headroom): boolean =>
  room !== undefined && room.quota > 0 && room.usage / room.quota > CROWDED_SHARE;

/**
 * What the browser will say about this origin, if anything.
 *
 * Absence means "cannot tell", never "fine": a browser that withholds the
 * estimate is not a browser with room to spare, so the caller falls back to
 * reacting to a failure rather than anticipating one.
 */
export const headroom = async (): Promise<Headroom> => {
  try {
    const estimate = await navigator.storage?.estimate?.();
    const { usage, quota } = estimate ?? {};
    return usage === undefined || quota === undefined
      ? undefined
      : { usage, quota };
  } catch {
    return undefined;
  }
};

/** Payloads by whether a row of their own workspace names them: the store is scoped. */
export const splitByUse = (payloads: Payload[], rows: Row[]): Found => {
  const toKey = (workspace: Id, digest: Digest) => `${workspace}:${digest}`;
  const wanted = new Set(rows.flatMap(({ workspace, entry }) => [...collectDigests([entry])].map((digest) => toKey(workspace, digest))));
  const isNamed = ({ workspace, digest }: Payload) => wanted.has(toKey(workspace, digest));
  return { garbage: payloads.filter((one) => !isNamed(one)), named: payloads.filter(isNamed) };
};

const totalSize = (payloads: Payload[]) => payloads.reduce((total, { size }) => total + size, 0);

/**
 * One pass.
 *
 * `room` is asked again at the end rather than assumed: what a sweep freed is
 * not the only thing that moved while it ran, and the verdict is about the
 * store as it now stands rather than about this pass's arithmetic.
 */
export const sweep = async (store: Sweepable, room: () => Promise<Headroom>): Promise<Reclamation> => {
  const { garbage, named } = await store.sweepBytes(splitByUse);
  const freedBytes = totalSize(garbage);

  const after = await room();
  if (!isCrowded(after)) return freedBytes > 0 ? { phase: "freed", freedBytes } : { phase: "clear" };

  /**
   * Still crowded with nothing left to take. Everything below is work that
   * has not been sent, so this names where it is rather than pretending
   * another pass would help.
   */
  return { phase: "short", heldBytes: totalSize(named), workspaces: [...new Set(named.map(({ workspace }) => workspace))] };
};

/**
 * One sweep at a time, across every tab on this origin.
 *
 * It reads everything that is stored, and a second one at the same time would find
 * nothing left to do. `ifAvailable` rather than queueing, so nobody waits to
 * learn that.
 */
export const alone = async <T>(
  work: () => Promise<T>,
  otherwise: T,
): Promise<T> => {
  const locks = navigator.locks;
  if (locks?.request === undefined) return work();
  return (await locks.request(
    "wsfs:reclaim",
    { ifAvailable: true },
    async (lock) => (lock === null ? otherwise : work()),
  )) as T;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  alone as aloneWith,
  splitPayloads,
  headroomWhen,
  sweepStore,
} from "./reclaim.harness";

declare namespace isCrowded {
  /** above 85% of the quota is worth a pass; "cannot tell" is never "fine", and never "crowded" */
  export type Cases = Table<
    typeof isCrowded,
    [
      [args: [room: { usage: 90; quota: 100 }], expected: true],
      [args: [room: { usage: 85; quota: 100 }], expected: false],
      [args: [room: { usage: 10; quota: 100 }], expected: false],
      [args: [room: { usage: 10; quota: 0 }], expected: false],
      [args: [room: undefined], expected: false],
    ]
  >;
}

declare namespace splitByUse {
  /** Garbage is what no row of its own workspace names, whatever another's does; what a difference is made from is named too. */
  export type Garbage = Expect<
    Invoke<typeof splitPayloads, []>,
    "=",
    { garbage: ["W-1:ORPHAN", "W-2:NAMED-IN-W1"]; named: ["W-1:NAMED", "W-1:MADE-FROM", "W-1:NAMED-IN-W1"] }
  >;
}

declare namespace sweep {
  /** under target, nothing to say */
  export type Clear = Expect<
    Invoke<typeof sweepStore, [garbage: false, crowdedAfter: false]>,
    "=",
    { verdict: { phase: "clear" }; droppedPayloads: [] }
  >;

  /** garbage gone and room enough: how much was freed */
  export type FreedSpace = Expect<
    Invoke<typeof sweepStore, [garbage: true, crowdedAfter: false]>,
    "=",
    { verdict: { phase: "freed"; freedBytes: 40 }; droppedPayloads: ["W-1:ORPHAN"] }
  >;

  /**
   * Still crowded with nothing left to take: THE VERDICT IS THE POINT. What is
   * left is unsent work, so it names how much and where, rather than pretend
   * another pass would help.
   */
  export type Short = Expect<
    Invoke<typeof sweepStore, [garbage: true, crowdedAfter: true]>,
    "=",
    {
      verdict: { phase: "short"; heldBytes: 30; workspaces: ["W-1", "W-2"] };
      droppedPayloads: ["W-1:ORPHAN"];
    }
  >;
}

declare namespace headroom {
  /** what the browser says, or `undefined` -- a browser that withholds it, or throws, is "cannot tell" */
  export type Cases = Table<
    typeof headroomWhen,
    [
      [args: [says: "estimate"], expected: { usage: 5; quota: 100 }],
      [args: [says: "nothing"], expected: undefined],
      [args: [says: "half"], expected: undefined],
      [args: [says: "throws"], expected: undefined],
    ]
  >;
}

declare namespace alone {
  /** no locks API: just do it; a lock held elsewhere: do nothing and say so */
  export type Cases = Table<
    typeof aloneWith,
    [
      [args: [locks: "absent"], expected: "worked"],
      [args: [locks: "free"], expected: "worked"],
      [args: [locks: "held"], expected: "otherwise"],
    ]
  >;
}
