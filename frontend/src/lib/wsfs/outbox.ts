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
 * write is stored as a DELTA against the one before it -- see `delta.ts` --
 * which is the size of what changed rather than the size of the file. A queue
 * that has been offline all afternoon is a few documents and a pile of diffs.
 *
 * AND IT NAMES ALL THAT ITS TEXT IS MADE OF: the whole text at the start, and
 * every delta from there to its own (`Entry.basis`). So it is read without any
 * other item, and nothing that becomes of another one, here or in another tab,
 * changes what it says. That is written as it is captured, and never again.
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
import { collectDigests, nowhere, type OutboxStore } from "./kept";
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
 * How many pieces a text may be made of, at most. The next one is stored whole,
 * so that an afternoon offline is not a row that names a thousand others' bytes.
 */
export const MOST_PIECES = 32;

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
  /**
   * Set when those bytes are a delta rather than the payload itself: what it is a
   * delta against. A whole text, and the deltas from there on, oldest first.
   */
  basis?: Digest[];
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
  capture: (request: SubmittedRequest, content?: Digest, basis?: Digest[]) => Entry;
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
  size: () => number;
};

const stampEntry = (
  request: HeldRequest,
  content?: Digest,
  basis?: Digest[],
): Entry => ({
  session,
  at: (readMintTime(request.transaction) ?? new Date()).toISOString(),
  request,
  ...(content === undefined ? {} : { content }),
  ...(basis === undefined ? {} : { basis }),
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
 * There are several places that move an item, and one of them is not a call at
 * all -- evicting an item changes what the ones behind it say they were made
 * from. A rule spread over all of them is one that gets all but one.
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
   * identical text hashes to one place -- and a chained write names all of its
   * predecessor's. Nothing is released while anything still points at it.
   */
  const isReferenced = (digest: Digest) =>
    items.some(
      (item) => collectDigests([item]).has(digest),
    );

  const findReleasable = (digests: Digest[]) => {
    const digestsToRelease: Digest[] = [];
    for (const digest of digests)
      if (!isReferenced(digest) && !digestsToRelease.includes(digest))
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

    evict: (transactions, { landed = false } = {}) => {
      const answeredTransactions = new Set(transactions);
      const stale: Digest[] = [];
      const evictions: Transaction[] = [];
      const amendments = new Set<Entry>();
      // Oldest first: each hands on what it was handed.
      for (const item of [...items]) {
        if (!answeredTransactions.has(item.request.transaction)) continue;
        const made = madeOn(item.request.transaction);
        items.splice(items.indexOf(item), 1);
        amendments.delete(item);
        if (made !== undefined)
          for (const one of pointPast(item.request.transaction, made, landed)) amendments.add(one);
        evictions.push(item.request.transaction);
        stale.push(...collectDigests([item]));
      }
      // One change, not two: a store may be killed between them.
      if (evictions.length > 0) store.recordChange({ entries: [...amendments], removals: evictions, landed });
      return findReleasable(stale);
    },
  };
};

/**
 * What `rows` say once those that are `gone` are: the ones that change, which are those
 * made from one of them. Of the rows that a browser has written down, whichever tab
 * wrote them (`indexed.ts`).
 */
export const amendBehind = (rows: Entry[], gone: { transaction: Transaction; landed: boolean }[]): Entry[] => {
  const amended = new Map<Transaction, Entry>();
  const all = queue(rows, {
    recordChange: ({ entries = [] }) => entries.forEach((entry) => amended.set(entry.request.transaction, entry)),
    recordAnswers: () => {},
  });
  for (const landed of [true, false])
    all.evict(gone.filter((one) => one.landed === landed).map(({ transaction }) => transaction), { landed });
  return [...amended.values()].filter(({ request }) => !gone.some(({ transaction }) => transaction === request.transaction));
};

/**
 * `rows`, and before each the ones it was made after that are not `written` down, as
 * `find` has them.
 */
export const withThoseAhead = (rows: Entry[], find: (transaction: Transaction) => Entry | undefined, isWritten: (transaction: Transaction) => boolean): Entry[] => {
  const all = new Map<Transaction, Entry>();
  const add = (row: Entry): void => {
    const { transaction } = row.request;
    if (all.has(transaction) || isWritten(transaction)) return;
    const ahead = row.after === undefined ? undefined : find(row.after);
    if (ahead !== undefined) add(ahead);
    all.set(transaction, row);
  };
  rows.forEach(add);
  return [...all.values()];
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
 * The text a queued write would send: the bytes it names, put together. A piece that
 * doesn't fit the one before it is as unreadable as one that is missing, and is said
 * as lost bytes, so that the pump drops this write rather than throws at whoever asked.
 */
export const textOf = async ({ request, content, basis = [] }: Entry, bytes: Store): Promise<string> => {
  const lost = (why: string) => new LostBytes(request.transaction, `Queued write ${request.transaction} ${why}`);
  const [whole, ...deltas] = await Promise.all([...basis, content].map((digest) => (digest === undefined ? undefined : bytes.text(digest))));
  if (basis.length > 0 && [whole, ...deltas.slice(0, -1)].includes(undefined)) throw lost("is a delta against text that is no longer readable");
  if (whole === undefined || deltas.includes(undefined)) throw lost("has lost its bytes");
  try {
    return deltas.reduce<string>((text, delta) => applyDelta(text, JSON.parse(delta!) as Delta), whole);
  } catch (reason) {
    throw lost(`is a delta that does not apply: ${(reason as Error).message}`);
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
      const text = await textOf(item, bytes);
      const request = withText(item.request, text);
      if (!add(request)) return { requests: submissions, unreadable, isRest: true };
    } catch (reason) {
      unreadable.push({
        transaction: item.request.transaction,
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
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  captureWrites,
  chainOf,
  evictFromChains,
  leaveAsDeltas,
  leaveWhileRead,
  loseAPiece,
  loseBytes,
  replayQueue,
  presentDeltaHead,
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
      basis: ["D-A"];
      recordedTransactions: ["01a01976-a100-7000-8000-000000000001", "TX-B", "TX-C"];
    }
  >;

  /** an entry's writes, oldest first -- not its renames, and not another file's */
  export type Chain = Expect<Invoke<typeof chainOf, []>, "=", ["W-1", "W-3"]>;

  /**
   * Answering the head of a chain releases no bytes that the write behind it is
   * made of, nor any other's: nothing still pointed at is. That write is told what
   * the head was made from, and the durable copy hears the removal and the
   * amendment as ONE change.
   */
  export type Evict = Expect<
    Invoke<typeof evictFromChains, []>,
    "=",
    {
      releasedDigests: ["D-SOLO"];
      tail: { basis: ["D-HEAD"]; after: undefined };
      change: { entries: ["TX-TAIL"]; removals: ["TX-SOLO", "TX-HEAD"] };
      remaining: ["TX-TAIL", "TX-SHARES"];
    }
  >;
}

declare namespace textOf {
  /**
   * A chain three deep is put together from the bytes each one names, whether
   * or not those in front are still in the queue.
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

  /** one that lacks what it is made from says that, and not that its own are gone */
  export type LostBasis = Expect<
    Invoke<typeof loseBytes, [which: "basis"]>,
    "=",
    {
      name: "LostBytes";
      transaction: "TX-1";
      message: "Queued write TX-1 is a delta against text that is no longer readable";
    }
  >;

  /**
   * Another tab may send a chain, so any of it can leave here while it is a delta still.
   * What stays reads, whichever go, at once or one after another.
   */
  export type LeavingAsDeltas = Table<
    typeof leaveAsDeltas,
    [
      [args: [["T-1", "T-2"]], expected: { read: ["one\ntwo\nthree\n", "two\nthree\nfour\n"]; follows: "T-2"; after: "T-3" }],
      [args: [["T-1", "T-2", "T-3"]], expected: { read: ["two\nthree\nfour\n"]; follows: "T-3"; after: undefined }],
      [args: [["T-1"], ["T-2"], ["T-3"]], expected: { read: ["two\nthree\nfour\n"]; follows: "T-3"; after: undefined }],
      [args: [["T-2"]], expected: { read: ["one\n", "one\ntwo\nthree\n", "two\nthree\nfour\n"]; follows: "T-2"; after: "T-3" }],
      [args: [["T-3"], ["T-2"]], expected: { read: ["one\n", "two\nthree\nfour\n"]; follows: "T-3"; after: undefined }],
    ]
  >;

  /** also while it is being read */
  export type LeavingWhileRead = Expect<Invoke<typeof leaveWhileRead, []>, "=", ["one\ntwo\nthree\n"]>;

  /**
   * Bytes that are lost take with them those that are made from them, and nothing else;
   * and a delta whose pieces read as some other text is lost bytes, not a throw.
   */
  export type LostPiece = Expect<Invoke<typeof loseAPiece, []>, "=", ["LostBytes", "LostBytes", "LostBytes", "whole", "LostBytes"]>;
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
   * a head that is a delta (the write in front of it left) is presented as its
   * text, and the write behind it still reads once it is answered
   */
  export type DeltaHead = Expect<
    Invoke<typeof presentDeltaHead, []>,
    "=",
    { requests: ["T-2"]; third: "one\ntwo\nthree\n" }
  >;
}
