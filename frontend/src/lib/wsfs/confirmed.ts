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

export type ConfirmedView = ReadonlyMap<Id, Metadata>;

type Reducer = (entry: Metadata, event: StreamEvent) => Metadata;

const applyName: Reducer = (entry, { transaction, value }) => ({
  ...entry,
  name: value as string,
  name_version: transaction,
});

const applyParent: Reducer = (entry, { transaction, value }) => ({
  ...entry,
  parent: (value as string | null) ?? null,
  parent_version: transaction,
});

const applyMove: Reducer = (entry, { transaction, value }) => {
  const { name, parent } = value as { name: string; parent?: string | null };
  return {
    ...entry,
    name,
    parent: parent ?? null,
    name_version: transaction,
    parent_version: transaction,
  };
};

const applyDelete: Reducer = (entry, { transaction, value }) => ({
  ...entry,
  deleted: value as boolean,
  deleted_version: transaction,
});

/**
 * A write says only that content changed, and which of its documents the file
 * has, if it has any. It carries no payload by design, so what it advances is the
 * token -- and the token is what invalidates a cache.
 */
const applyWrite: Reducer = (entry, { transaction, document }) => ({
  ...entry,
  content_version: transaction,
  document: document ?? null,
});

const CHANGES: Record<Exclude<StreamEvent["type"], "create">, Reducer> = {
  name: applyName,
  parent: applyParent,
  move: applyMove,
  delete: applyDelete,
  write: applyWrite,
};

const applyCreate = (event: StreamEvent) => event.value as Metadata;

/**
 * The map after one event. Nothing is mutated: a caller holding the previous
 * map still sees what it saw, which is what lets a render compare the two.
 */
export const applyEvent = (map: ConfirmedView, event: StreamEvent): ConfirmedView => {
  const next = new Map(map);
  if (event.type === "create") return next.set(event.id, applyCreate(event)), next;
  const entry = next.get(event.id);
  if (entry === undefined) return map; // an entry this client never saw created
  return next.set(event.id, CHANGES[event.type](entry, event)), next;
};

/** Replace-all. A snapshot is the whole truth, tombstones included. */
export const snapshot = (entries: Metadata[]): ConfirmedView =>
  new Map(entries.map((entry) => [entry.id, entry]));

export const empty = (): ConfirmedView => new Map();

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterEvent, snapshotOf, applyWithoutMutating } from "./confirmed.harness";

declare namespace applyEvent {
  /** each event moves exactly what it names, and the token that goes with it */
  export type Rename = Expect<
    Invoke<typeof afterEvent, [type: "name", value: "two.py"]>,
    "matches",
    { name: "two.py"; name_version: "TX-9"; parent_version: "V-1" }
  >;
  export type Reparent = Expect<
    Invoke<typeof afterEvent, [type: "parent", value: "F-1"]>,
    "matches",
    { parent: "F-1"; parent_version: "TX-9"; name_version: "V-1" }
  >;
  export type Move = Expect<
    Invoke<typeof afterEvent, [type: "move", value: { name: "m.py"; parent: "F-2" }]>,
    "matches",
    { name: "m.py"; parent: "F-2"; name_version: "TX-9"; parent_version: "TX-9" }
  >;
  /** a write says which document the file has, and one that says none has none: a page that guessed would begin another */
  export type WriteInADocument = Expect<
    Invoke<typeof afterEvent, [type: "write", value: "TX-9", document: "D-1"]>,
    "matches",
    { content_version: "TX-9"; document: "D-1"; name_version: "V-1" }
  >;
  export type WriteOfBytes = Expect<Invoke<typeof afterEvent, [type: "write", value: "TX-9"]>, "matches", { content_version: "TX-9"; document: null }>;
  /** a move to the root may leave `parent` out, and the root is null */
  export type MoveToRoot = Expect<
    Invoke<typeof afterEvent, [type: "move", value: { name: "m.py" }]>,
    "matches",
    { parent: null }
  >;
  export type Deletion = Expect<
    Invoke<typeof afterEvent, [type: "delete", value: true]>,
    "matches",
    { deleted: true; deleted_version: "TX-9" }
  >;
  /**
   * A write carries no payload by design: it advances the content token, and
   * the token is what invalidates a cache.
   */
  export type Write = Expect<
    Invoke<typeof afterEvent, [type: "write", value: null]>,
    "matches",
    { content_version: "TX-9"; name: "one.py" }
  >;
  /** a create brings the whole entry */
  export type Creation = Expect<
    Invoke<typeof afterEvent, [type: "create", value: { id: "E-2"; name: "new.py" }]>,
    "matches",
    { id: "E-2"; name: "new.py" }
  >;

  /**
   * Nothing is mutated: whoever holds the previous map still sees what they
   * saw -- and an event about an entry never created here is no change at all.
   */
  export type Immutable = Expect<
    Invoke<typeof applyWithoutMutating, []>,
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
