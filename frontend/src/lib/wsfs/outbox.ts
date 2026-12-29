/**
 * The queue of work this client has accepted and the server has not yet
 * answered.
 *
 * Successive writes to one entry CHAIN. They used to coalesce -- a later write
 * replaced an earlier one and inherited its token -- which kept the queue at
 * one item per file but threw away every snapshot but the last. A consumer
 * that writes at particular moments, so it can later say what the code was
 * when the user did some thing, needs all of them to reach the server. So each
 * one is kept, in order, and `writes.ts` puts one on the wire at a time.
 *
 * What keeps that from costing a document per keystroke is that a chained
 * write is stored as a DELTA against the one before it -- see `delta.ts`. The
 * head of a chain holds whole text; everything behind it holds an edit script,
 * which is the size of what changed rather than the size of the file. A queue
 * that has been offline all afternoon is a document and a pile of diffs.
 *
 * And an item is a row of POINTERS: content lives in the byte store under its
 * hash, never inline on the request. That was the claim this file already
 * made, and for text it was false -- the text sat in `request.content` AND
 * under its digest, so the store bought nothing on the commonest payload
 * there is. `content: null` on a queued write means "the bytes are the store's
 * business", and `writes.ts` puts them back on the way out.
 *
 * What an open file's document saves (`Save`) stands in the same chain, and
 * its text is kept in the same way.
 */
import type { Digest, Store } from "./bytes";
import { nowhere, type OutboxStore } from "./kept";
import { applyDelta, deltaBetween, type Delta } from "./delta";
import {
  isSave,
  isWrite,
  type Body,
  type Id,
  type Save,
  type SubmittedRequest,
  type Transaction,
  type Version,
  type Write,
} from "./contract";
import { session } from "./identity";
import { readMintTime } from "./minted";

/**
 * A text write with its body elided while it waits. `null` is the marker, and
 * it is a marker rather than an empty string so that a request which somehow
 * escapes without being filled in is refused by the server rather than
 * silently blanking a file.
 */
export type ElidedWrite = Omit<Write, "content"> & { content: Body | null };

/** A save with its text elided while it waits. */
export type HeldSave = Omit<Save, "content"> & { content: null };

export type HeldRequest = Exclude<SubmittedRequest, Write | Save> | ElidedWrite | HeldSave;

/** Whether this is a version of a file's content, once the server has it. */
export const isContent = (request: Pick<SubmittedRequest, "op">): request is ElidedWrite | HeldSave =>
  isWrite(request as SubmittedRequest) || isSave(request);

/**
 * What a chained write's stored bytes are a delta against.
 *
 * `content` is empty while the predecessor is still queued -- its digest is
 * simply read off it. It gets filled in when the predecessor LEAVES, because
 * at that moment this delta becomes the only thing that can still read those
 * bytes back, and the byte store would otherwise be told to forget them.
 */
export type Basis = { after: Transaction; content?: Digest };

/**
 * What a write's text was made from: a version the server issued, and on top
 * of that, writes of this client's own that were still in the queue.
 *
 * WRITTEN DOWN AS THE WRITE IS MADE, because nothing can tell afterwards. A
 * write sent after a version its text was not made from says that all that is
 * new in that version was taken out, whoever wrote it.
 */
export type Made = {
  /** The newest version in it that the server issued. */
  version: Version | null;
  /** The newest of this client's own writes in it, while that one is in the queue. */
  after?: Transaction;
};

export type Entry = {
  /** Which page load queued this. An older one never reached the screen. */
  session: string;
  /**
   * When the user acted, ISO 8601 with an explicit Z: sortable, unambiguous,
   * and for humans.
   *
   * READ OUT OF THE REQUEST'S OWN ID rather than off the clock a second time.
   * The transaction is a UUIDv7, so it already carries the millisecond it was
   * minted -- and that is the number the server will derive when it records
   * this. Two clock reads here would be two answers to one question, and the
   * one this client showed would be the one nobody else could see.
   */
  at: string;
  request: HeldRequest;
  /** Set when the request's payload lives in the byte store. */
  content?: Digest;
  /** Set when those bytes are a delta rather than the payload itself. */
  basis?: Basis;
  /** `Made.after`, for a write. Its `Made.version` is the request's `content_version`. */
  after?: Transaction;
};

export type Queue = {
  entries: () => Entry[];
  /**
   * Take note of a write as it is made. Its text has to be hashed before it can
   * be captured, and until then this is all that knows of it. `made` as it was
   * then, whatever is heard meanwhile. {@link Queue.drop} it if it never is captured.
   */
  begin: (write: { op: "write" | "save"; transaction: Transaction; id: Id; draft?: boolean | null }, made: Made) => void;
  drop: (transaction: Transaction) => void;
  /** What text made now, from what this client shows the file to say, is made from. `confirmed`: the version the server's word for the file is at. */
  makingOn: (entry: Id, confirmed: Version | null) => Made;
  /** What a write that is begun or queued was made from. */
  madeOn: (transaction: Transaction) => Made | undefined;
  capture: (request: SubmittedRequest, content?: Digest, basis?: Transaction) => Entry;
  /** The last write or save of an entry made here and still in the queue, or on its way into it. A draft too. */
  newest: (entry: Id) => Transaction | undefined;
  /**
   * Take these out. `landed`: the server has them, each as a version of its file,
   * so what was made after one is made from that version. What was made after one
   * that did not land has all that one was made from, and its text besides.
   */
  evict: (transactions: Iterable<Transaction>, options?: { landed?: boolean }) => Digest[];
  /** Every queued write and save of one entry, oldest first. */
  chain: (entry: Id) => Entry[];
  find: (transaction: Transaction) => Entry | undefined;
  /**
   * Replace a chained write's delta with the whole text it works out to, now
   * that it is the one going on the wire. Returns the digests that stopped
   * being needed.
   */
  promote: (transaction: Transaction, content: Digest) => Digest[];
  size: () => number;
};

const stampEntry = (
  request: HeldRequest,
  content?: Digest,
  basis?: Transaction,
): Entry => ({
  session,
  at: (readMintTime(request.transaction) ?? new Date()).toISOString(),
  request,
  ...(content === undefined ? {} : { content }),
  ...(basis === undefined ? {} : { basis: { after: basis } }),
});

/**
 * A text write goes in without its body. A binary one goes in whole, because
 * its body is ALREADY a pointer -- a hash, a size and a mime type -- so there
 * is no bulk on the request to take off it.
 */
const elide = (request: SubmittedRequest): HeldRequest => {
  if (isSave(request)) return { ...request, content: null };
  return isWrite(request) && request.content.type === "text" ? { ...request, content: null } : request;
};

export const isElided = (request: HeldRequest): request is ElidedWrite | HeldSave =>
  isContent(request) && request.content === null;

/** Whether the text of this item is in the byte store, whole or as a delta. */
export const hasText = ({ request }: Entry): boolean => isElided(request);

/** A write or a save as the server is sent it: with its text. */
export const withText = (request: ElidedWrite | HeldSave, text: string): Write | Save =>
  request.op === "save" ? { ...request, content: text } : ({ ...request, content: { type: "text", content: text } } as Write);

/**
 * `store` is told by the queue rather than by its callers.
 *
 * There are six places that move an item, three of them inside `writes.ts`,
 * and one of them is not a call at all -- evicting an item hands the digest it
 * was holding to the chained write behind it. A rule spread over six call
 * sites is one that gets five of them.
 */
export const queue = (initialEntries: Entry[] = [], store: OutboxStore = nowhere): Queue => {
  const items = [...initialEntries];
  /** Made, and not captured yet. */
  const begun = new Map<Transaction, { entry: Id; isSave: boolean; draft: boolean; made: Made }>();

  const madeOn = (transaction: Transaction): Made | undefined => {
    const item = items.find(({ request }) => request.transaction === transaction);
    if (item === undefined) return begun.get(transaction)?.made;
    return isContent(item.request) ? { version: item.request.content_version, after: item.after } : undefined;
  };

  /** Point what was made after `gone`, itself made from `made`, past it. Answers the items that changed. */
  const pointPast = (gone: Transaction, made: Made | undefined, landed: boolean): Entry[] => {
    const past = (one: Made): Made => {
      // A save says the version it was typed on, which may be older than what the server said when this was made after it.
      if (!landed) return one.after === gone ? { version: made?.version ?? one.version, after: made?.after } : one;
      return { version: gone, after: one.after === gone ? undefined : one.after };
    };
    /** Oldest first, so whatever was made after one of these comes after it. */
    const onTop = new Set([gone]);
    const changed: Entry[] = [];
    for (const item of items) {
      if (item.after === undefined || !onTop.has(item.after)) continue;
      onTop.add(item.request.transaction);
      const { version, after } = past(madeOn(item.request.transaction)!);
      item.request = { ...(item.request as ElidedWrite), content_version: version! };
      if (after === undefined) delete item.after;
      else item.after = after;
      changed.push(item);
    }
    for (const [transaction, one] of begun) {
      if (one.made.after === undefined || !onTop.has(one.made.after)) continue;
      onTop.add(transaction);
      one.made = past(one.made);
    }
    return changed;
  };

  /**
   * Two items can name one digest -- the store is content-addressed, so
   * identical text hashes to one place -- and a chained write names its
   * predecessor's. Nothing is released while anything still points at it.
   */
  const isReferenced = (digest: Digest) =>
    items.some(
      (item) => item.content === digest || item.basis?.content === digest,
    );

  const findReleasable = (digests: (Digest | undefined)[]) => {
    const digestsToRelease: Digest[] = [];
    for (const digest of digests)
      if (digest !== undefined && !isReferenced(digest) && !digestsToRelease.includes(digest))
        digestsToRelease.push(digest);
    return digestsToRelease;
  };

  return {
    entries: () => [...items],
    size: () => items.length,
    find: (transaction) =>
      items.find((item) => item.request.transaction === transaction),
    chain: (entry) =>
      items.filter(({ request }) => isContent(request) && request.id === entry),

    begin: ({ op, transaction, id, draft }, made) => void begun.set(transaction, { entry: id, isSave: op === "save", draft: draft === true, made }),
    drop: (transaction) => {
      const made = madeOn(transaction);
      if (!begun.delete(transaction)) return;
      pointPast(transaction, made, false);
    },
    madeOn,
    makingOn: (entry, confirmed) => {
      const texts = [
        ...items.flatMap(({ request }) => (isContent(request) && request.id === entry && !(request as Write).draft ? [{ transaction: request.transaction, isTyped: isSave(request) }] : [])),
        ...[...begun].flatMap(([transaction, one]) => (one.entry === entry && !one.draft ? [{ transaction, isTyped: one.isSave }] : [])),
      ];
      // A save says what is on screen here, whatever it was typed on. A write that was made
      // on anything but what the file showed will be refused: the file is shown without it.
      let shown: Transaction | undefined;
      for (const { transaction, isTyped } of texts) {
        const { version, after } = madeOn(transaction)!;
        if (isTyped || (version === confirmed && after === shown)) shown = transaction;
      }
      return shown === undefined ? { version: confirmed } : { version: confirmed, after: shown };
    },

    newest: (entry) =>
      [...begun].findLast(([, one]) => one.entry === entry)?.[0] ??
      items.findLast(({ request }) => isContent(request) && request.id === entry)?.request.transaction,

    capture: (request, content, basis) => {
      const made = begun.get(request.transaction)?.made;
      begun.delete(request.transaction);
      const item = stampEntry(
        elide(made === undefined ? request : ({ ...request, content_version: made.version } as SubmittedRequest)),
        content,
        basis,
      );
      if (made?.after !== undefined) item.after = made.after;
      items.push(item);
      store.recordChange({ entries: [item] });
      return item;
    },

    promote: (transaction, content) => {
      const item = items.find(
        (candidate) => candidate.request.transaction === transaction,
      );
      if (item === undefined) return [];
      const stale = [item.content, item.basis?.content];
      item.content = content;
      delete item.basis;
      store.recordChange({ entries: [item] });
      return findReleasable(stale);
    },

    evict: (transactions, { landed = false } = {}) => {
      const answeredTransactions = new Set(transactions);
      const stale: (Digest | undefined)[] = [];
      const evictions: Transaction[] = [];
      const amendments = new Set<Entry>();
      for (let at = items.length - 1; at >= 0; at -= 1) {
        const item = items[at]!;
        if (!answeredTransactions.has(item.request.transaction)) continue;
        const made = madeOn(item.request.transaction);
        items.splice(at, 1);
        amendments.delete(item);
        if (made !== undefined)
          for (const one of pointPast(item.request.transaction, made, landed)) amendments.add(one);
        evictions.push(item.request.transaction);
        /**
         * A chained write behind this one is a delta against bytes that are
         * about to be forgotten. Hand it the digest on the way past: it is now
         * the only reason those bytes are worth keeping.
         */
        const behind = items.find(
          (candidate) => candidate.basis?.after === item.request.transaction,
        );
        /**
         * Only WHOLE text. An item leaving while it is still a delta itself --
         * dropped because its own basis was lost, never promoted -- holds an
         * edit script, and a write handed that as the text to diff against
         * reads back as its edits applied to the script: a "delete mismatch",
         * or worse, garbage that happens to apply. Handed nothing, it is
         * unreadable and says so, and goes the way of the one in front.
         */
        if (behind?.basis !== undefined && item.content !== undefined && item.basis === undefined) {
          behind.basis.content = item.content;
          amendments.add(behind);
        }
        stale.push(item.content, item.basis?.content);
      }
      /**
       * One change, not two. A store told to remove these and separately to
       * amend those could be killed between the two, and what came back would
       * be a delta against a predecessor that is gone.
       */
      if (evictions.length > 0) store.recordChange({ entries: [...amendments], removals: evictions, landed });
      return findReleasable(stale);
    },
  };
};

/**
 * The bytes a queued write named are not there, and never will be.
 *
 * Told apart from every other failure a read can have, because the answers
 * are opposite: a store that REFUSED will likely answer next time, so the
 * write waits. Bytes that are GONE will not, so the write has to be given up
 * and said out loud -- and anything that keeps retrying it stops the queue
 * behind it moving at all.
 */
export class LostBytes extends Error {
  constructor(
    readonly transaction: Transaction,
    message: string,
  ) {
    super(message);
    this.name = "LostBytes";
  }
}

/**
 * The text a queued write would send, whether it is holding the whole thing or
 * a delta against the one in front of it.
 *
 * A delta's basis is read from the entry the chain names while that entry is
 * still queued, and from the digest it left behind once it is gone.
 */
export const textOf = async (
  item: Entry,
  queue: Queue,
  bytes: Store,
): Promise<string> => {
  const storedText = item.content === undefined ? undefined : await bytes.text(item.content);
  if (storedText === undefined)
    throw new LostBytes(
      item.request.transaction,
      `Queued write ${item.request.transaction} has lost its bytes`,
    );
  if (item.basis === undefined) return storedText;

  /**
   * Resolved through the entry the chain names while it is still queued, so a
   * chain three deep unwinds all the way to the whole text at its head. The
   * digest left behind by an entry that has gone needs no unwinding: nothing
   * leaves without being promoted first, so those bytes are already whole.
   */
  const ahead = queue.find(item.basis.after);
  const before =
    item.basis.content !== undefined
      ? await bytes.text(item.basis.content)
      : ahead === undefined
        ? undefined
        : await textOf(ahead, queue, bytes);
  if (before === undefined)
    throw new LostBytes(
      item.request.transaction,
      `Queued write ${item.request.transaction} is a delta against ` +
        `${item.basis.after}, which is no longer readable`,
    );
  /**
   * A basis that does not read the way the delta was made against is as
   * unreadable as one that is missing: said as lost bytes, so the pump drops
   * this write and the next one is stored whole, rather than thrown at
   * whoever asked.
   */
  try {
    return applyDelta(before, JSON.parse(storedText) as Delta);
  } catch (reason) {
    throw new LostBytes(
      item.request.transaction,
      `Queued write ${item.request.transaction} is a delta that does not ` +
        `apply to ${item.basis.after}: ${(reason as Error).message}`,
    );
  }
};

/** The edit script from one queued text to the next, ready to be stored. */
export const encodeDelta = (before: string, after: string): string =>
  JSON.stringify(deltaBetween(before, after));

/**
 * What a queued item could not say, and why.
 *
 * Its bytes are gone: the browser cleared the store, or the tab died between
 * the payload landing and the row that names it. The work is not recoverable
 * from anywhere -- but it is ONE transaction, and the queue behind it is
 * fine, so this is reported rather than thrown.
 */
export type Unreadable = { transaction: Transaction; why: string };


/** `isRest`: there was more than one request may carry, and what is left goes in the next. */
export type Presentation = { requests: SubmittedRequest[]; unreadable: Unreadable[]; isRest: boolean };

/**
 * The most text one request may carry, in bytes as JSON. The server's proxy
 * refuses a request over 70 MB (`backend/Caddyfile`). As much as a file of
 * bytes may be (`backend/wsfs/backend.py`).
 */
export const MOST_TEXT = 64 * 2 ** 20;

export const sizeInJson = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * What Initialize is given: the requests themselves, in the order they were
 * queued, with elided bodies filled back in.
 *
 * Only the FIRST queued write or save per entry is presented. The rest are chained
 * behind it, and each one's token is the transaction of the one in front --
 * which is a token the server can only agree with after it has accepted that
 * one. Replay is a single batch with no answers in it, so there is nowhere for
 * that agreement to happen; the followers go out afterwards, through the pump,
 * one answer at a time.
 *
 * NOTHING HERE THROWS. It used to, and the cost was the whole workspace: an
 * item whose bytes could not be read failed Initialize, the loop backed off
 * and re-entered at Initialize, and failed the same way for ever. One
 * unreadable transaction stopped every OTHER queued transaction from ever
 * being sent -- turning a single lost write into a queue that never drains
 * again. What cannot be read is named and left for the caller to evict.
 *
 * AS MUCH AS ONE REQUEST MAY CARRY (`limit`), from the front, and always the
 * first: a day's work offline can come to more, and a request that is refused
 * for its size is refused every time, so the workspace would not open again
 * in this browser. The caller asks again once these are answered.
 */
export const presentQueue = async (
  items: Entry[],
  queue: Queue,
  bytes: Store,
  limit = MOST_TEXT,
): Promise<Presentation> => {
  const writeIds = new Set<Id>();
  const submissions: SubmittedRequest[] = [];
  const unreadable: Unreadable[] = [];
  let size = 0;
  /** Whether it goes with the others, or is where the next request begins. */
  const add = (request: SubmittedRequest) => {
    size += sizeInJson(request);
    if (submissions.length > 0 && size > limit) return false;
    submissions.push(request);
    return true;
  };
  for (const item of items) {
    if (isContent(item.request)) {
      if (writeIds.has(item.request.id)) continue;
      writeIds.add(item.request.id);
    }
    if (!isElided(item.request)) {
      if (!add(item.request as SubmittedRequest)) return { requests: submissions, unreadable, isRest: true };
      continue;
    }
    try {
      const text = await textOf(item, queue, bytes);
      const request = withText(item.request, text);
      if (!add(request)) return { requests: submissions, unreadable, isRest: true };
      /**
       * PROMOTED, as the pump promotes what it sends. A head that is a
       * delta -- the write in front of it left already -- is going out
       * whole, and once it is answered the write behind it is handed this
       * item's bytes as the text to diff against. Handed a delta script
       * instead, that write's text came back as its edits applied to the
       * script: garbage, sent and stored as a version of the file.
       */
      if (item.basis !== undefined) {
        const whole = await bytes.put(text);
        await bytes.forget(queue.promote(item.request.transaction, whole));
      }
    } catch (reason) {
      /**
       * The transaction the READ blames, which for a broken chain is not the
       * one being presented: a delta three deep fails on whichever ancestor
       * lost its bytes, and that is the one there is nothing left of.
       */
      unreadable.push({
        transaction:
          reason instanceof LostBytes
            ? reason.transaction
            : item.request.transaction,
        why: reason instanceof Error ? reason.message : String(reason),
      });
    }
  }
  return { requests: submissions, unreadable, isRest: false };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  captureWrites,
  chainOf,
  deltaLeavingUnpromoted,
  evictFromChains,
  loseBytes,
  replayQueue,
  presentDeltaHead,
  promoteDelta,
  textOfChain,
} from "./outbox.harness";

declare namespace queue {
  /**
   * A text write goes in WITHOUT its body -- the bytes are the store's
   * business, under their digest -- and a binary one whole, since its body
   * is already a pointer. Its time is read out of its own v7 id, and the
   * durable copy is told.
   */
  export type Capture = Expect<
    Invoke<typeof captureWrites, []>,
    "=",
    {
      text: { content: null; digest: "D-1"; at: "2026-08-19T10:00:00.000Z" };
      binary: { content: "image/png" };
      basis: { after: "TX-A" };
      recordedTransactions: ["01a01976-a100-7000-8000-000000000001", "TX-B", "TX-C"];
    }
  >;

  /** an entry's writes, oldest first -- not its renames, and not another file's */
  export type Chain = Expect<Invoke<typeof chainOf, []>, "=", ["W-1", "W-3"]>;

  /**
   * Answering the head of a chain HANDS ITS DIGEST to the write behind it --
   * now the only reason those bytes are worth keeping -- and the durable copy
   * hears the removal and the amendment as ONE change: told separately, a
   * store killed between the two comes back holding a delta against bytes it
   * can no longer name. Nothing still pointed at is released.
   */
  export type Evict = Expect<
    Invoke<typeof evictFromChains, []>,
    "=",
    {
      releasedDigests: ["D-SOLO"];
      handedOverDigest: "D-HEAD";
      change: { entries: ["TX-TAIL"]; removals: ["TX-HEAD", "TX-SOLO"] };
      remaining: ["TX-TAIL", "TX-SHARES"];
    }
  >;

  /** promoting a delta to whole text drops its basis, and frees what nothing else names */
  export type Promote = Expect<
    Invoke<typeof promoteDelta, []>,
    "=",
    { releasedDigests: ["D-DELTA"]; content: "D-WHOLE"; basis: undefined }
  >;
}

declare namespace textOf {
  /**
   * A chain three deep unwinds to whole text through the entries it names;
   * and once the one in front has gone, through the digest it left behind.
   */
  export type Unwinds = Expect<
    Invoke<typeof textOfChain, []>,
    "=",
    { head: "one\n"; second: "one\ntwo\n"; third: "one\ntwo\nthree\n"; afterHeadLeft: "one\ntwo\n" }
  >;

  /**
   * Bytes that are gone are `LostBytes`, told apart from every other failure
   * because the answer is the opposite one: a store that refused will likely
   * answer next time, bytes that are gone never will -- so the write is given
   * up and said out loud rather than retried, stopping the queue behind it.
   */
  export type Loss = Expect<
    Invoke<typeof loseBytes, [which: "own"]>,
    "=",
    { name: "LostBytes"; transaction: "TX-1"; message: "Queued write TX-1 has lost its bytes" }
  >;

  /** a delta whose basis can no longer be read says which write it was waiting on */
  export type LostBasis = Expect<
    Invoke<typeof loseBytes, [which: "basis"]>,
    "=",
    {
      name: "LostBytes";
      transaction: "TX-1";
      message: "Queued write TX-1 is a delta against TX-0, which is no longer readable";
    }
  >;

  /**
   * a delta dropped before it was ever made whole hands the write behind it
   * nothing -- not its edit script -- so that one is lost bytes too; and a
   * delta whose basis reads as some other text is lost bytes, not a throw
   */
  export type DeltaLeavingUnpromoted = Expect<
    Invoke<typeof deltaLeavingUnpromoted, []>,
    "=",
    { handedDigest: undefined; third: "LostBytes"; mismatchedBasis: "LostBytes" }
  >;
}

declare namespace encodeDelta {
  export type Json = Expect<
    Invoke<typeof encodeDelta, [before: "ab", after: "abc"]>,
    "=",
    '[{"retain":2},{"insert":"c"}]'
  >;
}

declare namespace presentQueue {
  /**
   * What Initialize is given: only the FIRST write per entry (the rest are
   * chained behind it and go out through the pump, one answer at a time),
   * bodies filled back in, everything else as queued.
   *
   * NOTHING THROWS. A write whose bytes are gone is named and left out -- it
   * used to fail Initialize, and the loop re-entered at Initialize and failed
   * the same way for ever, so one lost write stopped every other from being
   * sent.
   */
  export type Replay = Expect<
    Invoke<typeof replayQueue, []>,
    "=",
    {
      requests: [
        { op: "create"; transaction: "C-1"; content: undefined },
        { op: "write"; transaction: "W-1"; content: "whole text" },
        { op: "write"; transaction: "B-1"; content: "binary" },
      ];
      unreadable: [{ transaction: "LOST"; why: "Queued write LOST has lost its bytes" }];
    }
  >;
  /**
   * a head that is a delta (the write in front of it left) is promoted as
   * it is presented: answered, it hands the write behind it whole text to
   * read against -- not its delta script, which made that write's text
   * garbage, sent and stored as a version
   */
  export type DeltaHead = Expect<
    Invoke<typeof presentDeltaHead, []>,
    "=",
    { requests: ["T-2"]; third: "one\ntwo\nthree\n" }
  >;
}
