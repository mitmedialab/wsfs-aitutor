/**
 * What the UI and the filesystem actually read.
 *
 *     effective = outbox.replayOver(confirmed)
 *
 * Optimistic updates are DERIVED, never applied. When a transaction is evicted
 * because its own event arrived, the confirmed change and the overlay's
 * removal cancel exactly and nothing flickers. When it is evicted by a
 * refusal, the view snaps back on its own -- undo is not an operation here,
 * it is a recomputation.
 *
 * An overlay never advances a version token: the token it presents has to stay
 * the one the SERVER has seen, or the next request would compare against a
 * value that was never issued. So the tokens cannot say who is responsible for
 * an optimistic value, and `authorship` is what says it instead.
 */
import type { ConfirmedView } from "./confirmed";
import type {
  Create,
  Id,
  Metadata,
  Move,
  Occurrence,
  Rename,
  Reparent,
  Transaction,
} from "./contract";
import { readMintTime } from "./minted";
import type { Entry, HeldRequest } from "./outbox";

export type View = ReadonlyMap<Id, Metadata>;

/** The four things about an entry that can move independently. */
export type Property = "name" | "parent" | "deleted" | "content";

/**
 * Which queued transaction is responsible for each property it overlays.
 * A property absent here is showing the confirmed value, and the confirmed
 * value carries its own token.
 */
export type Authorship = ReadonlyMap<Id, Partial<Record<Property, Transaction>>>;

export type Effective = {
  view: View;
  authorship: Authorship;
  /** Every transaction still waiting. A change whose author has left this set
   *  since is not taking effect -- it is being taken back. */
  queuedTransactions: ReadonlySet<Transaction>;
};

/**
 * When a QUEUED transaction happened, as far as anyone can yet say.
 *
 * `accepted_at` is null, and that is the whole point of it being nullable: this
 * client acted, nobody has agreed yet, and a UI that wants to mark pending
 * work has the fact rather than having to consult the outbox for it. When the
 * event for this transaction arrives the overlay disappears and the confirmed
 * entry underneath carries a real `accepted_at` -- so the null resolves by the
 * same cancellation that makes every other optimistic change stop flickering.
 */
const describePending = (request: HeldRequest): Occurrence => ({
  minted_at: readMintTime(request.transaction)?.toISOString() ?? null,
  offset: request.offset ?? null,
  accepted_at: null,
});

/**
 * What an op does, and what it does it to, in one place -- so a reader asking
 * "who set this" and a reader asking "what does it say" cannot disagree.
 *
 * Every one of them moves `modified_at`, `write` included -- it changes nothing
 * else about an entry, which is why it is absent from the confirmed path, and
 * it is the most ordinary reason a file's mtime moves. Only the mtime: a
 * queued write's transaction is NOT laid over `content_version`, because that
 * token is what invalidates the content cache, and the cache must not be told
 * a write landed before it did.
 */
type Overlay = {
  properties: readonly Property[];
  apply: (entry: Metadata, request: HeldRequest) => Metadata;
};

const OVERLAYS: Record<string, Overlay> = {
  rename: {
    properties: ["name"],
    apply: (entry, request) => ({ ...entry, name: (request as Rename).name }),
  },
  reparent: {
    properties: ["parent"],
    apply: (entry, request) => ({
      ...entry,
      parent: (request as Reparent).parent ?? null,
    }),
  },
  move: {
    properties: ["name", "parent"],
    apply: (entry, request) => ({
      ...entry,
      name: (request as Move).name,
      parent: (request as Move).parent ?? null,
    }),
  },
  delete: {
    properties: ["deleted"],
    apply: (entry) => ({ ...entry, deleted: true }),
  },
  write: { properties: ["content"], apply: (entry) => entry },
  save: { properties: ["content"], apply: (entry) => entry },
};

/** A create contributes an entry, so it is responsible for all of it. */
const CREATE_PROPERTIES: readonly Property[] = ["name", "parent", "deleted", "content"];

/**
 * A queued create has no confirmed entry to lay over, so it contributes one --
 * with its own transaction as every token, which is exactly what the server
 * will record if it accepts it.
 *
 * THE FIRST CLAUSE IS A PRECONDITION, not an observation. Called for an entry
 * the confirmed map already holds, this rewinds every version to the create.
 * Its one caller checks.
 */
const proposeEntry = (request: Create): Metadata => ({
  id: request.id,
  type: request.type,
  name: request.name,
  parent: request.parent ?? null,
  name_version: request.transaction,
  parent_version: request.transaction,
  deleted_version: request.transaction,
  content_version: request.content ? request.transaction : null,
  modified_at: describePending(request),
});

const credit = (
  authorship: Map<Id, Partial<Record<Property, Transaction>>>,
  entry: Id,
  properties: readonly Property[],
  transaction: Transaction,
) => {
  const already = authorship.get(entry) ?? {};
  for (const property of properties) already[property] = transaction;
  authorship.set(entry, already);
};

export const of = (confirmedView: ConfirmedView, outboxEntries: Entry[]): Effective => {
  const view = new Map(confirmedView);
  const authorship = new Map<Id, Partial<Record<Property, Transaction>>>();
  const queuedTransactions = new Set<Transaction>();

  for (const { request } of outboxEntries) {
    queuedTransactions.add(request.transaction);
    if (request.op === "create") {
      /**
       * Only when there is nothing to lay it over, which is the precondition
       * `proposeEntry` is written for and did not used to check.
       *
       * A create leaves the outbox when the STREAM carries it, not when the
       * response acknowledges it, so there is a real window in which the
       * server has confirmed the create AND writes after it while the create
       * is still queued here. `proposeEntry` sets all four of an entry's versions
       * to the create's own transaction -- right for an entry that exists
       * nowhere else, and a rewind for one the server has moved on. Laying it
       * over hid every write since, and because only the stream drains the
       * outbox it stayed hidden rather than righting itself.
       */
      if (!view.has(request.id)) {
        view.set(request.id, proposeEntry(request));
        credit(authorship, request.id, CREATE_PROPERTIES, request.transaction);
      }
      continue;
    }
    const entry = view.get(request.id);
    const overlay = OVERLAYS[request.op];
    if (entry === undefined || overlay === undefined) continue;
    view.set(request.id, {
      ...overlay.apply(entry, request),
      modified_at: describePending(request),
    });
    credit(authorship, request.id, overlay.properties, request.transaction);
  }

  return { view, authorship, queuedTransactions };
};

export const live = (view: View): Metadata[] =>
  [...view.values()].filter((entry) => !entry.deleted);

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { overlayOne, liveNames, queueForAnUnseenEntry } from "./effective.harness";

declare namespace of {
  /**
   * A queued rename shows its name, and says who is responsible for it -- but
   * the TOKEN stays the server's, or the next request would present a value
   * that was never issued. And it is pending: nobody has accepted it yet.
   */
  export type Rename = Expect<
    Invoke<typeof overlayOne, [op: "rename"]>,
    "=",
    {
      entry: { name: "renamed.py"; parent: null; deleted: false; name_version: "V-1"; content_version: "V-1"; accepted_at: null };
      authorship: { name: "TX-1" };
    }
  >;

  export type Move = Expect<
    Invoke<typeof overlayOne, [op: "move"]>,
    "=",
    {
      entry: { name: "moved.py"; parent: "F-1"; deleted: false; name_version: "V-1"; content_version: "V-1"; accepted_at: null };
      authorship: { name: "TX-1"; parent: "TX-1" };
    }
  >;

  export type Delete = Expect<
    Invoke<typeof overlayOne, [op: "delete"]>,
    "=",
    {
      entry: { name: "one.py"; parent: null; deleted: true; name_version: "V-1"; content_version: "V-1"; accepted_at: null };
      authorship: { deleted: "TX-1" };
    }
  >;

  /**
   * A queued write moves `modified_at` and NOTHING else: its transaction is not
   * laid over `content_version`, because that token invalidates the content
   * cache, and the cache must not be told a write landed before it did.
   */
  export type Write = Expect<
    Invoke<typeof overlayOne, [op: "write"]>,
    "=",
    {
      entry: { name: "one.py"; parent: null; deleted: false; name_version: "V-1"; content_version: "V-1"; accepted_at: null };
      authorship: { content: "TX-1" };
    }
  >;

  /** a create of something nobody has seen contributes the entry, every token its own */
  export type Create = Expect<
    Invoke<typeof overlayOne, [op: "create"]>,
    "=",
    {
      entry: { name: "new.py"; parent: null; deleted: false; name_version: "TX-1"; content_version: "TX-1"; accepted_at: null };
      authorship: { name: "TX-1"; parent: "TX-1"; deleted: "TX-1"; content: "TX-1" };
    }
  >;

  /** a create with no content has no content token yet */
  export type CreateEmpty = Expect<
    Invoke<typeof overlayOne, [op: "create-without-content"]>,
    "matches",
    { entry: { content_version: null } }
  >;

  /**
   * WHAT WENT WRONG ONCE. A create leaves the outbox when the STREAM carries
   * it, so the server can have confirmed the create AND writes after it while
   * it is still queued here. Laid over the confirmed entry it rewound every
   * token to the create's -- hiding every write since, for good. It is only
   * proposed when there is nothing to lay it over.
   */
  export type CreateAlreadyConfirmed = Expect<
    Invoke<typeof overlayOne, [op: "create-already-confirmed"]>,
    "=",
    {
      entry: { name: "one.py"; parent: null; deleted: false; name_version: "V-1"; content_version: "V-1"; accepted_at: "confirmed" };
      authorship: undefined;
    }
  >;

  /** a change to an entry this client never saw is left out of the view, and still waits */
  export type Unknown = Expect<
    Invoke<typeof queueForAnUnseenEntry, []>,
    "=",
    { queuedTransactions: ["TX-1", "TX-2"]; inView: ["E-1"] }
  >;
}

declare namespace live {
  export type DropsTombstones = Expect<Invoke<typeof liveNames, []>, "=", ["kept.py"]>;
}
