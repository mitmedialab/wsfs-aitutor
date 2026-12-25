/**
 * One content write per entry on the wire at a time.
 *
 * The server's compare-and-swap is exact: a write presents the token it
 * believes is current, and if it is not, the write is refused. That is the
 * right rule, and this client used to break it against itself. Two writes to
 * one file minted moments apart BOTH read the same token, because a queued
 * write is deliberately not laid over `content_version` -- see the note in
 * `effective.ts`, which is about keeping the content cache honest. So the
 * second one presented a token the first had already replaced, and lost.
 *
 * The fix is not to relax the swap. It is to stop asking two questions with
 * one answer:
 *
 *   - what token invalidates my cached bytes?   the confirmed one, still
 *   - what token do I write against?            the one in front of me
 *
 * The second question is this file's. Writes to one entry queue in order, one
 * goes out at a time, and the next presents the transaction of the one before
 * it once that one has been accepted. A chain of a client's own writes lands
 * as a chain. A write from somebody ELSE landing in the middle still refuses
 * everything behind it, because their token is one nobody here can name --
 * which is the protection the swap exists to give, kept intact.
 *
 * Waiting for the answer, rather than the stream event, is what makes the
 * queue affordable: only the head of a chain holds whole text, and the rest
 * are deltas against it, so the wait costs a diff rather than a document.
 */
import { digestOf, type Digest, type Store } from "./bytes";
import type { Payload } from "./content";
import {
  isKept,
  UNSOUND,
  type Body,
  type Id,
  type Response,
  type SubmittedRequest,
  type Transaction,
  type Version,
  type Write,
} from "./contract";
import { jitter } from "./loop";
import { offset } from "./minted";
import {
  encodeDelta,
  isElided,
  LostBytes,
  textOf,
  type Entry,
  type Queue,
  type Unreadable,
} from "./outbox";

export type Wiring = {
  queue: Queue;
  bytes: Store;
  /** Put one request on the wire. */
  send: (request: SubmittedRequest) => Promise<Response>;
  /** Recompute and announce -- the same door every other state change uses. */
  announce: () => void;
  /** Hold what a queued write says the file contains, under its own token. */
  remember: (version: Transaction, payload: Payload) => void;
  /** The server answered this write, on whichever attempt. Told before its caller is, who may have given up. */
  answered?: (transaction: Transaction) => void;
  /** The confirmed content token for an entry: what the stream last said. */
  token: (entry: Id) => Version | null;
  /** This client's state cannot be reconciled by rebasing; start over. */
  unsound: () => void;
  /** Queued work whose bytes are gone: it can never be sent, however often. */
  onLoss?: (entries: Unreadable[]) => void;
  /**
   * Anything that has to reach the server before a write for this entry can,
   * or `undefined` when there is nothing to wait for.
   *
   * In practice this is one thing: the entry's own CREATE. Creates do not go
   * through this pump -- they are sent the moment they are minted -- and the
   * chain this drains holds writes alone, so without this the two have no
   * order between them at all. A write that overtakes its create is refused
   * `no such entry`, and the text somebody typed goes with it.
   *
   * WAITED ON HERE, at the point of SENDING, and deliberately not earlier.
   * The write is already captured in the outbox by the time this is asked --
   * that is what makes it survive a reload and be replayed by Initialize.
   * Holding it back before the capture would be trading one lost write for a
   * worse one.
   */
  findBarrier?: (entry: Id) => Promise<unknown> | undefined;
  /**
   * How long a file's chain waits before trying again after a send failed:
   * from `minMs`, doubling to `maxMs`, jittered. See `retryLater`.
   */
  retry?: { minMs: number; maxMs: number };
};

/** From half a second to thirty, like the sync loop's own ladder. */
export const RETRY = { minMs: 500, maxMs: 30_000 };

export type Pump = {
  /**
   * Queue a write and return the server's answer to it. The transaction is
   * the caller's already -- it minted it -- because the change is announced
   * before this promise has anything to say.
   */
  write: (
    entry: Id,
    request: Write,
    payload: string | Uint8Array,
    mime: string,
  ) => Promise<Response>;
  /**
   * Start the queue moving again for every entry holding one. Called after a
   * reconcile, which is the moment a queue restored from storage -- or one
   * stalled by a connection that went away mid-chain -- gets to carry on.
   */
  resume: () => void;
  /**
   * The version a write to this entry that skips the queue should follow: the
   * last of this client's own that the server has, or is being told now, and
   * otherwise what it last confirmed. Writes still waiting are passed over:
   * the server has not heard of them, and refuses what follows them. Given
   * `write`, one of this client's own, only what was made before it counts.
   */
  toFollow: (entry: Id, write?: Transaction) => Version | null;
  /**
   * Tell whoever waits for a write what the server said of it, when that came
   * by Initialize or by the stream. It leaves the queue then, and nothing is sent
   * from here that would be answered.
   */
  settle: (transaction: Transaction, answer: Response) => void;
  /** Cancel every retry this is waiting to make. */
  stop: () => void;
};

const isText = (payload: string | Uint8Array): payload is string =>
  typeof payload === "string";

export const toPayload = (payload: string | Uint8Array, mime: string): Payload =>
  isText(payload)
    ? { kind: "text", text: payload }
    : { kind: "binary", bytes: payload, mime };

export const pump = (wiring: Wiring): Pump => {
  const { queue, bytes } = wiring;

  /** Answers owed to callers, by the transaction they are about. */
  const resolvers = new Map<Transaction, (answer: Response) => void>();
  const rejecters = new Map<Transaction, (error: unknown) => void>();
  const settle = (transaction: Transaction, answer: Response) => {
    // Sent by another page, or by Initialize: as it was made. See `versionFor`.
    const row = queue.find(transaction)?.request as Write | undefined;
    if (row !== undefined && !followed.has(transaction)) followed.set(transaction, row.content_version);
    resolvers.get(transaction)?.(answer);
    resolvers.delete(transaction);
    rejecters.delete(transaction);
  };
  /** The version each write from this machine was sent after. Kept once they have left the queue. */
  const followed = new Map<Transaction, Version | null>();
  /** Sent and still unanswered, or answered and not yet off the queue. */
  const inFlight = new Set<Transaction>();
  /**
   * What THIS page queued. A page that loads picks up every row queued on the
   * workspace -- which is how a tab that died gets its work replayed -- and
   * that includes rows of tabs that are alive and pumping their own. Those
   * are promoted to whole text by the tab that owns them, not here, so a
   * write of ours chained behind one is a delta against bytes this page may
   * never be handed, and comes back unreadable. Chains are made only behind
   * our own.
   */
  const ours = new Set<Transaction>();
  /**
   * Sent and accepted AS CONTENT: the tokens a follower may write against.
   *
   * A draft is answered without being rejected and is still not one of these.
   * It never became the file's content, so the server never issued its
   * transaction as a version -- presenting it would be presenting a token
   * nobody has heard of.
   */
  const acceptedTransactions = new Set<Transaction>();
  const drainingEntries = new Set<Id>();

  /**
   * A FAILED SEND IS TRIED AGAIN ON ITS OWN.
   *
   * It used to wait for something else to come along: the next write to the
   * same file, or a reconcile. Neither is coming in the case that matters. A
   * student who types and then stops -- to ask the tutor about it, say --
   * makes no next write, and a server shedding load turns saves away while
   * the stream, which it does not gate, stays healthy and never reconnects.
   * So the last thing they typed sat in the outbox: for tens of seconds in
   * production's busy hours, and until the next visit when the tab closed.
   *
   * Per entry, backing off from `minMs` to `maxMs` and jittered, so a class's
   * worth of clients turned away together do not come back together. Any
   * answer from the server -- accepted, refused or kept -- is the end of it.
   */
  const backoff = wiring.retry ?? RETRY;
  const retries = new Map<Id, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  let stopped = false;

  const retryLater = (entry: Id) => {
    if (stopped) return;
    const retry = retries.get(entry) ?? { delay: backoff.minMs };
    retries.set(entry, retry);
    if (retry.timer !== undefined) return;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      retry.delay = Math.min(retry.delay * 2, backoff.maxMs);
      void drain(entry);
    }, jitter(retry.delay));
  };

  const clearRetry = (entry: Id) => {
    clearTimeout(retries.get(entry)?.timer);
    retries.delete(entry);
  };

  /** One entry's captures, in the order they were asked for. */
  const pendingCaptures = new Map<Id, Promise<unknown>>();

  /**
   * Queueing a write is not instantaneous -- the payload is hashed, and a
   * chained one is diffed against the text in front of it -- so two writes
   * asked for in the same tick would otherwise race to be captured. That is
   * not a nicety: the loser would be stored as a delta against a tail that is
   * no longer the tail, and the chain would say the user typed things in an
   * order they did not. The order they were ASKED for is the only order that
   * means anything here, so it is the one this holds them to.
   */
  const inOrder = async <T>(entry: Id, work: () => Promise<T>): Promise<T> => {
    const before = pendingCaptures.get(entry) ?? Promise.resolve();
    const mine = before.then(work, work);
    pendingCaptures.set(
      entry,
      mine.catch(() => undefined),
    );
    return mine;
  };

  /**
   * Bookkeeping about transactions the queue no longer holds is bookkeeping
   * about nothing. Dropped here rather than on a hook, so no caller has to
   * remember to tell this file that an eviction happened.
   */
  const tidy = () => {
    const queuedTransactions = new Set(
      queue.entries().map(({ request }) => request.transaction),
    );
    for (const set of [inFlight, acceptedTransactions])
      for (const transaction of [...set])
        if (!queuedTransactions.has(transaction)) set.delete(transaction);
  };

  const release = (digests: Digest[]) => {
    if (digests.length > 0) void bytes.forget(digests);
  };

  /**
   * Where a write's payload goes. Text behind another write for the same entry
   * is stored as the edit script from that one to this; everything else is
   * stored whole.
   */
  const stage = async (
    entry: Id,
    payload: string | Uint8Array,
  ): Promise<{
    body: string | Uint8Array;
    content: Digest;
    basis?: Transaction;
  }> => {
    const chain = queue.chain(entry);
    const tail = chain[chain.length - 1];
    const whole = async () => ({
      body: payload,
      content: await digestOf(payload),
    });
    if (
      !isText(payload) ||
      tail === undefined ||
      !isElided(tail.request) ||
      !ours.has(tail.request.transaction)
    )
      return whole();

    /**
     * A tail whose bytes are gone cannot be diffed against, and refusing on
     * its account would stop the person typing over a write that is already
     * lost. Stored whole instead: the tail is no more readable than it was,
     * `drain` still drops it on the way out, and this write does not need it.
     */
    let before: string;
    try {
      before = await textOf(tail, queue, bytes);
    } catch (reason) {
      if (!(reason instanceof LostBytes)) throw reason;
      return whole();
    }

    const delta = encodeDelta(before, payload);
    /**
     * A delta is only worth having if it is smaller. A rewrite diffs to
     * remove-everything/insert-everything, and JSON-encoding that is bigger
     * than the text it describes -- so chaining it would cost space AND make
     * the write unreadable if its predecessor were ever lost.
     */
    return delta.length >= payload.length
      ? whole()
      : {
          body: delta,
          content: await digestOf(delta),
          basis: tail.request.transaction,
        };
  };

  /**
   * Staged and queued with nothing in between, and retried if the tail moved.
   *
   * Staging is not instantaneous -- it reads the write in front, diffs against
   * it, and hashes the result -- and the answer to that write can arrive
   * during it. The tail then leaves the queue, taking the hand-off that would
   * have given this delta the bytes it needs, and what gets queued is a delta
   * against a predecessor that is not there: unreadable, and unreadable
   * FOREVER once the queue survives the page that made it.
   *
   * The check and the capture have no `await` between them, which is what
   * makes them one step. Nothing is thrown away but a delta that turned out to
   * describe nothing.
   */
  const captureWrite = async (
    entry: Id,
    request: Write,
    payload: string | Uint8Array,
  ): Promise<void> => {
    for (;;) {
      const { body, content, basis } = await stage(entry, payload);
      if (basis !== undefined && queue.find(basis) === undefined) continue;
      /**
       * Row first, bytes second, and no `await` between the check and the
       * capture. Bytes with no row are work that is gone unnoticed; a row
       * with no bytes is work that is gone and SAYS so, which `presentQueue`
       * can report and drop. (`indexed.ts` writes both down in one
       * transaction, being handed them in one breath.)
       *
       * That is the right order for a tab that dies, and the wrong thing to
       * leave behind when the store simply REFUSES. The caller is told that
       * this write failed, and still has the text; a row left behind would be
       * the tail that the next write is made against, and would then be
       * reported as work that was lost. So the row comes back out with it.
       */
      const queuedEntry = queue.capture(
        { ...request, offset: offset() },
        content,
        basis,
      );
      ours.add(queuedEntry.request.transaction);
      try {
        await bytes.put(body, content);
      } catch (reason) {
        release(queue.evict([queuedEntry.request.transaction]));
        throw reason;
      }
      return;
    }
  };

  /**
   * The version `write` goes after: the newest, while all that the file was
   * given since the write was made is this machine's own, and so in its text.
   *
   * WITH SOMEBODY ELSE'S AMONG IT, the version the write was made on, and the
   * server refuses it. Sent after the newest, it said that what a classmate
   * had stored meanwhile was taken out: several saves typed with no
   * connection did that, all but the first, which Initialize presents as made.
   */
  const versionFor = (write: Write, newest: Version | null): Version | null => {
    let version = newest;
    while (version !== null && version !== write.content_version && followed.has(version))
      version = followed.get(version) ?? null;
    return newest !== null && version === write.content_version ? newest : write.content_version;
  };

  /**
   * The request as it goes out: body filled back in, token chosen now rather
   * than when it was queued.
   *
   * Promoting first is what keeps the chain readable. This item's delta is
   * about to stop being the shortest description of it -- the one in front is
   * leaving -- so it is written out whole while the bytes it needs are still
   * there, and whatever that frees is handed back to the store.
   */
  const materialize = async (item: Entry, ahead: Entry | undefined) => {
    const request = item.request as Write;
    let body: Body = request.content;

    if (isElided(item.request)) {
      const text = await textOf(item, queue, bytes);
      body = { type: "text", content: text };
      if (item.basis !== undefined) {
        /**
         * BYTES FIRST HERE, and the asymmetry with `captureWrite` is the point.
         *
         * There the row is the only record that the user asked for anything,
         * so it goes first. Here the row already exists and is already
         * readable -- as a delta against the write in front of it -- so
         * nothing is recorded only in the bytes at any moment, and the order
         * is chosen by what a refusal costs instead.
         *
         * `promote` re-points the row at whole text AND deletes the basis, so
         * running it first and then failing to store destroys both readings
         * of a write that was valid and durable a moment earlier. Run last it
         * cannot fail, and until it runs the delta is still the truth.
         *
         * The cost is an orphaned payload if this dies in between: a leak,
         * not a loss, and `reclaim.ts` collects it.
         */
        const whole = await digestOf(text);
        await bytes.put(text, whole);
        release(queue.promote(request.transaction, whole));
      }
    }

    /**
     * The token in front, but only while it is still in the queue: once the
     * stream has carried it the confirmed answer is the same one, and it is
     * the one that stays right if this chain is picked up after a reload.
     *
     * With nothing in front, the confirmed token -- and where there is no
     * confirmed token at all, the one the request was minted with. That is a
     * file whose CREATE is itself still queued: the entry exists nowhere but
     * this outbox, and the only name its content has is the transaction that
     * is bringing it into existence.
     *
     * Either only as far as nobody else has written since: `versionFor`.
     */
    const against = versionFor(
      request,
      ahead !== undefined && acceptedTransactions.has(ahead.request.transaction)
        ? ahead.request.transaction
        : wiring.token(request.id),
    );
    followed.set(request.transaction, against);

    /**
     * What the server diffs this against if it has to keep it. Only ever the
     * write in front of THIS chain, and only a hint: naming it cannot make
     * this land, and leaving it out costs the server space rather than
     * correctness. See `refusals` on the backend.
     */
    const predecessor = ahead?.request.transaction ?? null;

    return {
      ...request,
      content: body,
      content_version: against,
      predecessor,
    } as SubmittedRequest;
  };

  const drain = async (entry: Id) => {
    if (drainingEntries.has(entry)) return;
    drainingEntries.add(entry);
    try {
      for (;;) {
        /**
         * Let the entry exist before writing to it.
         *
         * Everything queued is already written down, so this delays sending
         * and loses nothing: a reload replays the outbox whether or not the
         * create had been answered by the time the tab went away.
         *
         * Failure is not waited out twice. A create that was refused leaves
         * the writes behind it with nothing to attach to, and they are
         * refused in their turn and reported -- which is the answer, not a
         * reason to hold them here for ever.
         */
        await wiring.findBarrier?.(entry)?.catch(() => undefined);

        tidy();
        const chain = queue.chain(entry);
        const at = chain.findIndex(
          (item) => !inFlight.has(item.request.transaction),
        );
        if (at < 0) return;

        const item = chain[at]!;
        const transaction = item.request.transaction;
        inFlight.add(transaction);

        const abandon = (error: unknown) => {
          inFlight.delete(transaction);
          rejecters.get(transaction)?.(error);
          resolvers.delete(transaction);
          rejecters.delete(transaction);
        };

        let outgoing: SubmittedRequest;
        try {
          outgoing = await materialize(item, chain[at - 1]);
        } catch (error) {
          /**
           * Bytes that are GONE, rather than a store that refused. Retrying
           * cannot help and this is the only place that finds out: Initialize
           * names and drops these, but a client whose stream is healthy never
           * reaches Initialize, so without this the entry stops here and is
           * retried identically for ever.
           *
           * `continue`, not `return`, and it cascades on its own: an item
           * evicted while still a delta hands the write behind it nothing
           * (an edit script is not text to diff against), so that one fails
           * the same way on the next turn and is dropped too, until the
           * poison is out and the rest of the chain goes.
           */
          if (error instanceof LostBytes) {
            release(queue.evict([error.transaction]));
            wiring.onLoss?.([{ transaction: error.transaction, why: error.message }]);
            abandon(error);
            continue;
          }
          /**
           * Never left this machine, and nothing about the item changed:
           * `materialize` writes the whole text down before it re-points the
           * row at it, so a store that refused leaves the delta that was
           * already there. Still queued, still readable, tried again shortly
           * (`retryLater`). This entry stops here so nothing behind it
           * overtakes it.
           */
          abandon(error);
          retryLater(entry);
          return;
        }

        let answer: Response;
        try {
          answer = await wiring.send(outgoing);
        } catch (error) {
          /**
           * Nothing was answered, so nothing is known -- least of all whether
           * the server saw it. The item stays queued and is sent again
           * shortly (`retryLater`) -- safe, because the server records a
           * transaction once however often it arrives -- and this entry stops
           * here so that what is behind it cannot overtake it.
           */
          abandon(error);
          retryLater(entry);
          return;
        }
        clearRetry(entry);

        wiring.answered?.(transaction);
        settle(transaction, answer);

        if (isKept(answer)) {
          /**
           * Kept, not applied. It leaves the queue like a refusal -- no event
           * will follow it either -- but it is not a failure and the writes
           * behind it carry on against the token it presented.
           */
          release(queue.evict([transaction]));
          continue;
        }

        if (!answer.rejected) {
          acceptedTransactions.add(transaction);
          continue;
        }

        if (answer.reason === UNSOUND) wiring.unsound();
        /**
         * Refused at the very version this client was told of, so those in
         * front of it, which the server took, are behind that version, and
         * the stream will not say so any more. They go too, or whatever comes
         * next is sent after them and refused as well.
         */
        const isBehind = answer.version != null && answer.version === wiring.token(entry);
        const passed = isBehind ? chain.slice(0, at).map(({ request }) => request.transaction) : [];
        release(queue.evict([...passed, transaction]));
        wiring.announce();
      }
    } finally {
      drainingEntries.delete(entry);
    }
  };

  return {
    settle,

    resume: () => {
      const entries = new Set(
        queue.entries().map(({ request }) => request.id as Id),
      );
      for (const entry of entries) void drain(entry);
    },

    toFollow: (entry, write) => {
      const chain = queue.chain(entry);
      const at = chain.findIndex(({ request }) => request.transaction === write);
      const heard = (at < 0 ? chain : chain.slice(0, at))
        .filter(({ request }) => !(request as Write).draft)
        .findLast(
          ({ request: { transaction } }) =>
            inFlight.has(transaction) || acceptedTransactions.has(transaction),
        );
      return heard?.request.transaction ?? wiring.token(entry);
    },

    stop: () => {
      stopped = true;
      for (const { timer } of retries.values()) clearTimeout(timer);
      retries.clear();
    },

    write: (entry, request, payload, mime) => {
      const answer = new Promise<Response>((settle, reject) => {
        resolvers.set(request.transaction, settle);
        rejecters.set(request.transaction, reject);
      });
      /**
       * Registered before anything is awaited, and the place in the queue is
       * taken before anything is awaited, so a caller that issues two writes
       * without waiting for the first gets them in the order it issued them.
       */
      void inOrder(entry, async () => {
        try {
          await captureWrite(entry, request, payload);
          wiring.remember(request.transaction, toPayload(payload, mime));
          wiring.announce();
          void drain(entry);
        } catch (error) {
          /**
           * Nothing is queued. Either the capture never happened, or the
           * bytes it named could not be stored and `captureWrite` took the row
           * back with them -- so there is nothing here to undo, only to say.
           */
          rejecters.get(request.transaction)?.(error);
          resolvers.delete(request.transaction);
          rejecters.delete(request.transaction);
        }
      });
      return answer;
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  adoptedTailIsNotChained,
  answerWith,
  chainOfTwo,
  diskFullOnTheWayOut,
  followAcrossTheirs,
  heldBackIsKept,
  loseBytesOnTheWayOut,
  noBarrierNoDelay,
  refusedCreateStillDrains,
  refusedIsNotRetried,
  retryAlone,
  sendFails,
  stopWhileWaiting,
  storeRefuses,
  waitsForCreate,
} from "./writes.harness";

declare namespace pump {
  /**
   * A write behind a row this page did not queue -- another live tab's,
   * picked up on load -- is stored whole; the next, behind our own, chains.
   */
  export type AdoptedTailIsNotChained = Expect<
    Invoke<typeof adoptedTailIsNotChained, []>,
    "=",
    { behindTheirs: "whole"; behindOurs: "OURS-1" }
  >;

  /**
   * A write waits for the entry's create before it goes.
   *
   * THE BUG THIS EXISTS FOR. Creates never go through this pump and the chain
   * it drains holds writes alone, so without the barrier this write races its
   * own create, arrives first, and is refused `no such entry` -- taking the
   * text somebody typed with it.
   */
  export type WaitsForCreate = Expect<
    Invoke<typeof waitsForCreate, []>,
    "=",
    { sendsWhileCreating: 0; sendsAfterCreate: 1; sentTransaction: "TX-1" }
  >;

  /**
   * A write held back for a create is already in the outbox.
   *
   * WHY THE BARRIER IS AT THE SEND AND NOT THE CAPTURE. Nothing is on the
   * wire, but the work is written down -- so a tab closed right here comes
   * back and Initialize replays it. Holding the write before the capture
   * would trade a refused write for a vanished one.
   */
  export type HeldBackIsKept = Expect<
    Invoke<typeof heldBackIsKept, []>,
    "=",
    { sends: 0; queuedTransactions: ["TX-1"] }
  >;

  /**
   * A create that was refused does not strand the writes behind it: the write
   * goes and is refused in its turn, which is an answer the caller gets.
   * Waiting for ever on a create that will never land would be the one
   * outcome with nothing to report.
   */
  export type RefusedCreateStillDrains = Expect<
    Invoke<typeof refusedCreateStillDrains, []>,
    "=",
    { sends: 1 }
  >;

  /** with nothing to wait for, a write goes straight out */
  export type NoBarrierNoDelay = Expect<Invoke<typeof noBarrierNoDelay, []>, "=", { sends: 1 }>;

  /**
   * ONE WRITE PER ENTRY ON THE WIRE, and the next presents the one in front.
   *
   * Two writes minted moments apart both read the confirmed token, and the
   * second used to present one the first had already replaced -- and lose.
   * Here the second waits for the first's answer, goes out against the
   * first's transaction (and names it as its predecessor), and travels as
   * whole text although it was queued as a delta.
   */
  export type ChainOfTwo = Expect<
    Invoke<typeof chainOfTwo, []>,
    "=",
    {
      beforeFirstAnswer: ["TX-1"];
      wire: [
        { transaction: "TX-1"; against: "V-1"; predecessor: null; text: "# long enough that a delta is the smaller\n" },
        {
          transaction: "TX-2";
          against: "TX-1";
          predecessor: "TX-1";
          text: "# long enough that a delta is the smaller\nprint(2)\n";
        },
      ];
      storedAsDelta: true;
      rememberedVersions: ["TX-1", "TX-2"];
    }
  >;

  /**
   * SOMEBODY ELSE'S SAVE REFUSES EVERY ONE MADE BEFORE IT WAS HEARD OF. The
   * first of several typed offline was refused, and those behind it went as
   * if they had been made after the classmate's version: each took the
   * classmate's lines out of the file. So also when the first had landed, and
   * when a save was only tried again.
   */
  export type AcrossTheirs = [
    Expect<
      Invoke<typeof followAcrossTheirs, [stored: "before the first"]>,
      "=",
      { followed: ["TX-1 after V-1", "TX-2 after V-1"]; file: "V-THEIRS" }
    >,
    Expect<
      Invoke<typeof followAcrossTheirs, [stored: "after the first"]>,
      "=",
      { followed: ["TX-1 after V-1", "TX-2 after V-1"]; file: "V-THEIRS" }
    >,
    Expect<
      Invoke<typeof followAcrossTheirs, [stored: "between a send and its retry"]>,
      "=",
      { followed: ["TX-1 after V-1", "TX-1 after V-1", "TX-2 after V-1"]; file: "V-THEIRS" }
    >,
  ];

  /**
   * What each answer does to the queue. Applied stays queued until the
   * stream carries it; a draft and a refusal leave at once (no event will
   * follow either); a refusal is announced, so the view snaps back; and a
   * token the server never issued means this client must start over.
   */
  export type Answers = [
    Expect<Invoke<typeof answerWith, [answer: "applied"]>, "=", { caller: "applied"; queuedTransactions: ["TX-1"]; announcements: 1; unsound: 0 }>,
    Expect<Invoke<typeof answerWith, [answer: "draft"]>, "=", { caller: "draft"; queuedTransactions: []; announcements: 1; unsound: 0 }>,
    Expect<Invoke<typeof answerWith, [answer: "refused"]>, "=", { caller: "refused"; queuedTransactions: []; announcements: 2; unsound: 0 }>,
    Expect<Invoke<typeof answerWith, [answer: "unsound"]>, "=", { caller: "refused"; queuedTransactions: []; announcements: 2; unsound: 1 }>,
  ];

  /**
   * Nothing answered, nothing known: the write stays queued, and the caller
   * hears the failure. The write behind it never overtakes it -- the next
   * drain (here, the one that write starts) tries the first again, and stops
   * at it again. (Before the retry timer's first turn; see `RetryAlone`.)
   */
  export type SendFails = Expect<
    Invoke<typeof sendFails, []>,
    "=",
    { caller: "offline"; queuedTransactions: ["TX-1", "TX-2"]; sentTransactions: ["TX-1", "TX-1"] }
  >;

  /**
   * A store that refuses the bytes takes the row back with them: left behind,
   * it would be the chain's tail, made of bytes that nobody can read, and be
   * reported as lost.
   */
  export type StoreRefuses = Expect<
    Invoke<typeof storeRefuses, []>,
    "=",
    { caller: "quota"; queuedTransactions: []; sends: 0 }
  >;

  /**
   * A disk that refuses the whole text of a write kept as a difference leaves
   * the difference as good as it was: the write goes on the next try, with all
   * of its text. Pointed at the whole text first, it could never be read again.
   */
  export type DiskFullOnTheWayOut = Expect<
    Invoke<typeof diskFullOnTheWayOut, []>,
    "=",
    {
      caller: "quota";
      sent: ["# long enough that a delta is the smaller\n", "# long enough that a delta is the smaller\nprint(2)\n"];
      lostTransactions: [];
    }
  >;

  /**
   * Bytes that are GONE on the way out are given up and said out loud -- not
   * retried for ever, which would stop the queue behind them.
   */
  export type LossOnTheWayOut = Expect<
    Invoke<typeof loseBytesOnTheWayOut, []>,
    "=",
    { lostTransactions: ["TX-1"]; caller: "LostBytes"; queuedTransactions: [] }
  >;
}

declare namespace toPayload {
  export type Text = Expect<
    Invoke<typeof toPayload, [payload: "hi", mime: "text/plain"]>,
    "=",
    { kind: "text"; text: "hi" }
  >;

  /**
   * A FAILED SEND IS TRIED AGAIN WITH NOBODY ASKING. It used to wait for the
   * next write to the same file, or a reconnect -- and in production the
   * student who stopped typing to ask about their code had neither, so what
   * they last typed sat in the outbox for tens of seconds, or until their
   * next visit. The caller still hears the first failure; the write lands
   * anyway, and once it has, nothing more is sent.
   */
  export type RetryAlone = Expect<
    Invoke<typeof retryAlone, []>,
    "=",
    { caller: "turned away"; sends: 3; sendsAfterLanding: 0; queuedTransactions: ["TX-1"] }
  >;

  /** A stopped pump makes no more requests, whatever it was waiting to retry. */
  export type StopWhileWaiting = Expect<Invoke<typeof stopWhileWaiting, []>, "=", { sends: 1 }>;

  /** Only a failure is retried. A refusal is an answer, and it is the end. */
  export type RefusedIsNotRetried = Expect<Invoke<typeof refusedIsNotRetried, []>, "=", { sends: 1 }>;
}
