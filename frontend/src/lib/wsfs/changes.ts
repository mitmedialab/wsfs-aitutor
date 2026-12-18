/**
 * What moved, and who moved it.
 *
 * `watch` used to say only that SOMETHING had changed, which left every
 * consumer to work out what -- and the only general way to do that is to
 * re-derive the whole view and compare it, which is what a file tree resetting
 * itself on every keystroke actually is.
 *
 * A change names one entry, one thing about it, and the transaction
 * responsible for what it says now. That last part is what lets a consumer
 * recognize its own work: it minted the transaction, so a change carrying it
 * is one it has already made and need not make again.
 *
 * Changes are DERIVED, by comparing the effective view before and after --
 * never emitted from the request or the event that caused them. Two
 * consequences fall out of that and both are wanted:
 *
 *   - a stream event that merely confirms this client's own queued work
 *     announces NOTHING, because the overlay's removal and the confirmed
 *     value cancel exactly;
 *   - a refusal announces the change that takes it back, without anybody
 *     having to model undo.
 */
import type { Id, Metadata, Transaction } from "./contract";
import type { Effective, Authorship, Property } from "./effective";

/** What every change carries, whatever kind it is. */
type Attribution = {
  entry: Id;
  /** The transaction responsible for what this says now. */
  by: Transaction;
  /**
   * Set when a queued transaction is being TAKEN BACK rather than taking
   * effect: the server refused it, and the view snapped back on its own.
   *
   * A consumer skips its own work taking effect, because it has already done
   * it. It must never skip the undoing of that work, which it did not do and
   * did not ask for -- and `by` alone cannot tell the two apart, because the
   * value a refusal restores can perfectly well be one this client asserted
   * earlier and is still waiting on.
   */
  retraction?: Transaction;
};

export type Change = Attribution &
  (
    /**
     * An entry this client had never seen. `now.deleted` may be set: a
     * snapshot carries tombstones, and a consumer that only draws live
     * entries skips those rather than adding and removing them.
     */
    | { kind: "appearance"; now: Metadata }
    /** An entry that stopped existing rather than being deleted. */
    | { kind: "disappearance"; was: Metadata }
    | { kind: "rename"; from: string; to: string }
    | { kind: "reparent"; from: Id | null; to: Id | null }
    | { kind: "removal" }
    | { kind: "restoration" }
    /** The content token moved. What it moved TO is read, never carried. */
    | { kind: "write" }
    /**
     * The server agreed to something this client had only proposed.
     *
     * Nothing else says so. Confirming your own work changes no value a
     * reader can see -- that is the whole point of the overlay and the
     * confirmation canceling -- but `modified.accepted` stops being null at
     * exactly this moment, and anything marking work as pending has to hear
     * about it to stop.
     */
    | { kind: "acceptance" }
  );

export type Watcher = (changes: readonly Change[]) => void;

/** The token each property carries when it is showing a confirmed value. */
const TOKENS = {
  name: "name_version",
  parent: "parent_version",
  deleted: "deleted_version",
  content: "content_version",
} as const satisfies Record<Property, keyof Metadata>;

/**
 * The transaction responsible for what a property currently says: the queued
 * one if an overlay is showing, and the property's own token otherwise.
 */
const responsible = (
  entry: Metadata,
  authorship: Authorship,
  property: Property,
): Transaction | null =>
  authorship.get(entry.id)?.[property] ?? entry[TOKENS[property]] ?? null;

/**
 * What a property SAYS -- which is not always its value.
 *
 * For a name, a parent and a tombstone it is the value, with the wire's
 * optionality flattened: an absent parent and a null one are the same root,
 * and an absent tombstone is alive. Comparing the raw fields would announce a
 * change every time the server spelled the same fact differently.
 *
 * For content it is the transaction that wrote it, because that is all the
 * metadata holds -- a write advances a token and nothing else, and an overlay
 * cannot advance that token without presenting the server one it never issued.
 */
const says = (
  property: Property,
  entry: Metadata,
  authorship: Authorship,
): string | boolean | null =>
  property === "name"
    ? entry.name
    : property === "parent"
      ? (entry.parent ?? null)
      : property === "deleted"
        ? entry.deleted === true
        : responsible(entry, authorship, "content");

const differ = (
  property: Property,
  before: Effective,
  after: Effective,
  was: Metadata,
  now: Metadata,
) => says(property, was, before.authorship) !== says(property, now, after.authorship);

/**
 * Whether the transaction that was speaking for this has since left the queue
 * WITHOUT its value surviving -- which is a refusal, and the only case where a
 * consumer has to act on a transaction of its own.
 */
const findRetraction = (
  property: Property,
  before: Effective,
  after: Effective,
  was: Metadata,
): Transaction | undefined => {
  const speaker = responsible(was, before.authorship, property);
  if (speaker === null) return undefined;
  return before.queuedTransactions.has(speaker) && !after.queuedTransactions.has(speaker) ? speaker : undefined;
};

const diffEntry = (
  before: Effective,
  after: Effective,
  was: Metadata,
  now: Metadata,
): Change[] => {
  const changes: Change[] = [];

  const attribution = (property: Property) => ({
    entry: now.id,
    by: responsible(now, after.authorship, property)!,
    ...(findRetraction(property, before, after, was) === undefined
      ? {}
      : { retraction: findRetraction(property, before, after, was) }),
  });

  if (differ("name", before, after, was, now))
    changes.push({ ...attribution("name"), kind: "rename", from: was.name, to: now.name });

  if (differ("parent", before, after, was, now))
    changes.push({
      ...attribution("parent"),
      kind: "reparent",
      from: was.parent ?? null,
      to: now.parent ?? null,
    });

  if (differ("deleted", before, after, was, now))
    changes.push({
      ...attribution("deleted"),
      kind: now.deleted === true ? "removal" : "restoration",
    });

  // A folder has no content token at all, so it never moves.
  if (now.content_version != null && differ("content", before, after, was, now))
    changes.push({ ...attribution("content"), kind: "write" });

  return changes;
};

/**
 * Every change between two effective views, in an order a consumer can apply
 * one at a time: departures first, so a name a departing entry held is free
 * before an arriving one asks for it.
 */
export const between = (before: Effective, after: Effective): Change[] => {
  const removals: Change[] = [];
  const arrivals: Change[] = [];
  const alterations: Change[] = [];

  for (const [entry, was] of before.view) {
    if (after.view.has(entry)) continue;
    const by = responsible(was, before.authorship, "name")!;
    const retraction = before.queuedTransactions.has(by) && !after.queuedTransactions.has(by) ? by : undefined;
    removals.push({ entry, by, ...(retraction ? { retraction } : {}), kind: "disappearance", was });
  }

  for (const [entry, now] of after.view) {
    const was = before.view.get(entry);
    if (was === undefined) {
      arrivals.push({
        entry,
        by: responsible(now, after.authorship, "name")!,
        kind: "appearance",
        now,
      });
      continue;
    }
    alterations.push(...diffEntry(before, after, was, now));
  }

  return [...removals, ...arrivals, ...alterations, ...findAcceptances(before, after, [
    ...removals,
    ...arrivals,
    ...alterations,
  ])];
};

/**
 * Every queued transaction that has left the outbox with its value intact.
 *
 * Leaving is either an acceptance or a refusal, and a refusal has already
 * said so: it is the `retraction` on the change that took it back. What is
 * left over landed.
 *
 * A refusal that happened to change nothing a reader can see would be counted
 * here as an acceptance. It takes a transaction whose value was already the
 * confirmed one, which is a request that asked for nothing.
 */
const findAcceptances = (
  before: Effective,
  after: Effective,
  announcements: readonly Change[],
): Change[] => {
  const retractions = new Set(
    announcements.map((change) => change.retraction).filter((by) => by !== undefined),
  );
  const landings: Change[] = [];

  for (const [entry, properties] of before.authorship) {
    for (const by of new Set(Object.values(properties))) {
      if (by === undefined || after.queuedTransactions.has(by) || retractions.has(by)) continue;
      landings.push({ kind: "acceptance", entry, by });
    }
  }
  return landings;
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { scenario } from "./changes.harness";

declare namespace between {
  /**
   * A stream event that merely confirms this client's own queued rename
   * announces NOTHING that moved -- the overlay's removal and the confirmed
   * value cancel exactly -- only that it was accepted, which is the one fact
   * that did change (`modified.accepted` stops being null).
   */
  export type OwnWorkConfirmed = Expect<
    Invoke<typeof scenario, [name: "own rename confirmed"]>,
    "=",
    [{ kind: "acceptance"; entry: "E-1"; by: "TX-1" }]
  >;

  /**
   * A refusal announces the change that takes it back, attributed to the
   * value it restores and marked `retraction` -- so a consumer that skips its
   * own work taking effect does not also skip its undoing.
   */
  export type Refusal = Expect<
    Invoke<typeof scenario, [name: "own rename refused"]>,
    "=",
    [{ entry: "E-1"; by: "V-1"; retraction: "TX-1"; kind: "rename"; from: "renamed.py"; to: "one.py" }]
  >;

  /** somebody else's rename, arriving on the stream */
  export type TheirRename = Expect<
    Invoke<typeof scenario, [name: "their rename"]>,
    "=",
    [{ entry: "E-1"; by: "TX-THEIRS"; kind: "rename"; from: "one.py"; to: "theirs.py" }]
  >;

  /** an absent parent and a null one are the same root, and say nothing */
  export type SameRootSpelledTwice = Expect<
    Invoke<typeof scenario, [name: "parent spelled differently"]>,
    "=",
    []
  >;

  export type Reparent = Expect<
    Invoke<typeof scenario, [name: "reparent"]>,
    "=",
    [{ entry: "E-1"; by: "TX-2"; kind: "reparent"; from: null; to: "F-1" }]
  >;

  export type RemovalAndRestoration = [
    Expect<Invoke<typeof scenario, [name: "removal"]>, "matches", [{ kind: "removal"; by: "TX-2" }]>,
    Expect<Invoke<typeof scenario, [name: "restoration"]>, "matches", [{ kind: "restoration"; by: "TX-3" }]>,
  ];

  /** the content token moving is a write; what it moved TO is read, never carried */
  export type Write = Expect<
    Invoke<typeof scenario, [name: "write"]>,
    "=",
    [{ entry: "E-1"; by: "TX-2"; kind: "write" }]
  >;

  /** a folder has no content token, so it never says it was written */
  export type FolderNeverWritten = Expect<
    Invoke<typeof scenario, [name: "folder renamed"]>,
    "matches",
    [{ kind: "rename" }]
  >;

  /** an entry this client had never seen, tombstone and all */
  export type Appearance = Expect<
    Invoke<typeof scenario, [name: "appearance"]>,
    "matches",
    [{ kind: "appearance"; entry: "E-2"; by: "V-1"; now: { name: "two.py" } }]
  >;

  /**
   * DEPARTURES FIRST, then arrivals, then the rest: a name a departing entry
   * held is free before an arriving one asks for it.
   */
  export type Order = Expect<
    Invoke<typeof scenario, [name: "one leaves as another takes its name"]>,
    "matches",
    [{ kind: "disappearance"; entry: "E-1" }, { kind: "appearance"; entry: "E-2" }, { kind: "write"; entry: "E-3" }]
  >;

  /** a queued create the server refused vanishes, and says it is being taken back */
  export type CreateRefused = Expect<
    Invoke<typeof scenario, [name: "own create refused"]>,
    "matches",
    [{ kind: "disappearance"; entry: "E-9"; by: "TX-C"; retraction: "TX-C" }]
  >;
}
