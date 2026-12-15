/**
 * This client's replica of server truth.
 *
 * ONE DOOR: it is mutated by an Initialize snapshot (replace-all) and by
 * stream events, and by nothing else. A response to a request never touches it
 * -- responses adjudicate the outbox. That is what makes the ordering question
 * disappear: a response and its event may arrive in either order, because only
 * one of them carries state.
 */
import type { Id, Metadata, StreamEvent } from "./contract";

export type Confirmed = ReadonlyMap<Id, Metadata>;

type Applied = (entry: Metadata, event: StreamEvent) => Metadata;

const named: Applied = (entry, { transaction, value }) => ({
  ...entry,
  name: value as string,
  name_version: transaction,
});

const reparented: Applied = (entry, { transaction, value }) => ({
  ...entry,
  parent: (value as string | null) ?? null,
  parent_version: transaction,
});

const moved: Applied = (entry, { transaction, value }) => {
  const { name, parent } = value as { name: string; parent?: string | null };
  return {
    ...entry,
    name,
    parent: parent ?? null,
    name_version: transaction,
    parent_version: transaction,
  };
};

const deleted: Applied = (entry, { transaction, value }) => ({
  ...entry,
  deleted: value as boolean,
  deleted_version: transaction,
});

/**
 * A write says only that content changed. It carries no payload by design, so
 * what it advances is the token -- and the token is what invalidates a cache.
 */
const written: Applied = (entry, { transaction }) => ({
  ...entry,
  content_version: transaction,
});

const CHANGES: Record<Exclude<StreamEvent["type"], "create">, Applied> = {
  name: named,
  parent: reparented,
  move: moved,
  delete: deleted,
  write: written,
};

const born = (event: StreamEvent) => event.value as Metadata;

/**
 * The map after one event. Nothing is mutated: a caller holding the previous
 * map still sees what it saw, which is what lets a render compare the two.
 */
export const applied = (map: Confirmed, event: StreamEvent): Confirmed => {
  const next = new Map(map);
  if (event.type === "create") return next.set(event.id, born(event)), next;
  const entry = next.get(event.id);
  if (entry === undefined) return map; // an entry this client never saw created
  return next.set(event.id, CHANGES[event.type](entry, event)), next;
};

/** Replace-all. A snapshot is the whole truth, tombstones included. */
export const snapshot = (entries: Metadata[]): Confirmed =>
  new Map(entries.map((entry) => [entry.id, entry]));

export const empty = (): Confirmed => new Map();

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterEvent, snapshotOf, untouched } from "./confirmed.harness";

declare namespace applied {
  /** each event moves exactly what it names, and the token that goes with it */
  export type Renamed = Expect<
    Invoke<typeof afterEvent, [type: "name", value: "two.py"]>,
    "matches",
    { name: "two.py"; name_version: "TX-9"; parent_version: "V-1" }
  >;
  export type Reparented = Expect<
    Invoke<typeof afterEvent, [type: "parent", value: "F-1"]>,
    "matches",
    { parent: "F-1"; parent_version: "TX-9"; name_version: "V-1" }
  >;
  export type Moved = Expect<
    Invoke<typeof afterEvent, [type: "move", value: { name: "m.py"; parent: "F-2" }]>,
    "matches",
    { name: "m.py"; parent: "F-2"; name_version: "TX-9"; parent_version: "TX-9" }
  >;
  /** a move to the root may leave `parent` out, and the root is null */
  export type MovedToRoot = Expect<
    Invoke<typeof afterEvent, [type: "move", value: { name: "m.py" }]>,
    "matches",
    { parent: null }
  >;
  export type Deleted = Expect<
    Invoke<typeof afterEvent, [type: "delete", value: true]>,
    "matches",
    { deleted: true; deleted_version: "TX-9" }
  >;
  /**
   * A write carries no payload by design: it advances the content token, and
   * the token is what invalidates a cache.
   */
  export type Written = Expect<
    Invoke<typeof afterEvent, [type: "write", value: null]>,
    "matches",
    { content_version: "TX-9"; name: "one.py" }
  >;
  /** a create brings the whole entry */
  export type Created = Expect<
    Invoke<typeof afterEvent, [type: "create", value: { id: "E-2"; name: "new.py" }]>,
    "matches",
    { id: "E-2"; name: "new.py" }
  >;

  /**
   * Nothing is mutated: whoever holds the previous map still sees what they
   * saw -- and an event about an entry never created here is no change at all.
   */
  export type Immutable = Expect<
    Invoke<typeof untouched, []>,
    "=",
    { previousStillSays: "one.py"; unknownEntryIsSameMap: true }
  >;
}

declare namespace snapshot {
  /** replace-all, tombstones included, and keyed by id */
  export type Whole = Expect<
    Invoke<typeof snapshotOf, [ids: ["A", "B", "GONE"]]>,
    "=",
    { ids: ["A", "B", "GONE"]; tombstoneKept: true; emptyIsEmpty: true }
  >;
}
