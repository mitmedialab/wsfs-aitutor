/**
 * Waiting for the server to have heard of something.
 *
 * Two things are waited on. An answer to one of this client's own
 * transactions (`createAnswers`): a run waits for its snapshot, because the server
 * keeps no run against a snapshot it has not got, and a question to the tutor
 * waits a while for the saves of what is on screen. And an entry existing at all (`createArrivals`): a room is opened the moment
 * a file is, and the server answers for an entry minted a moment ago with a
 * truthful 404. Waiting for an entry gives up in the end and goes anyway;
 * waiting for an answer does only when it is given a limit. `connect`
 * (`workspace.ts`) makes one of each and lets them go as answers and events
 * arrive; they are tested through it (`connect.snapshot`, `connect.openDocument`).
 */
import type { Id, Response, Transaction } from "./contract";
import type { OutboxStore } from "./kept";

/** What is said to whoever waits for a change that was withdrawn (`Workspace.withdraw`). */
export class Withdrawn extends Error {}

/** What `createAnswers` hands back. */
export type Answers = {
  /**
   * Every transaction this client sent that the server answered.
   *
   * The confirmed map says what each entry is at NOW, which is a different
   * question from what the server can rebuild, and three things fall through
   * the gap: a draft, a refusal, and an applied write that a later write has
   * since superseded. None of them is any entry's current version; all three
   * are on the server and rebuildable from it.
   *
   * An answer is the proof. Whatever the server decided, it wrote the
   * transaction down before saying so.
   *
   * Written down with the queue, and NEVER PRUNED.
   *
   * It used to drop whatever the confirmed map covered, on the reasoning that
   * a current version is already answered for. That is true exactly until the
   * next write to that file: the map only ever holds what an entry is at NOW,
   * so a transaction pruned while it was current became, the moment something
   * superseded it, a transaction neither the map nor this set could speak for
   * -- and `unsettled` called work that was safely on the server unsettled,
   * for ever.
   *
   * Which is the opposite of this set's whole purpose. It is three ids per
   * answer; being complete is worth more than being small.
   */
  answeredTransactions: Set<Transaction>;
  /** The server answered `transaction`, by whichever way: write it down, and let go of anybody waiting for it. */
  recordAnswer: (transaction: Transaction, answer: Response) => void;
  /**
   * What the server says of `transaction` IN THE END: on whichever try, and by a
   * response, a reconnect or the stream. To be asked for as it is made. Rejects
   * once it is clear that it will never be sent (`giveUp`); otherwise it is
   * pending for as long as there is no answer.
   */
  finalAnswer: (transaction: Transaction) => Promise<Response>;
  /** `transaction` is not in the queue, or not any more, and never went. */
  giveUp: (transaction: Transaction, reason: unknown) => void;
  /**
   * Settles once the server has answered `transaction`, however it ruled --
   * or once `within` has passed, if it is given. Resolves to whether it was
   * answered.
   */
  awaitAnswer: (transaction: Transaction, within?: number) => Promise<boolean>;
};

/**
 * The answers this client has had to its own transactions, starting from
 * those a previous page load wrote down (`RestoredOutbox.answeredTransactions`), and anybody
 * waiting for one. Each answer is written down through `store`.
 */
export const createAnswers = (store: OutboxStore, transactions: Iterable<Transaction>): Answers => {
  const recordedTransactions = new Set<Transaction>(transactions);

  /** Everybody waiting for the server to answer one of this client's own. */
  const awaitingAnswer = new Map<Transaction, Set<() => void>>();

  /** Everybody who wants to know what it was. */
  const asked = new Map<Transaction, { promise: Promise<Response>; resolve: (answer: Response) => void; reject: (reason: unknown) => void }>();

  const recordAnswer = (transaction: Transaction, answer: Response) => {
    recordedTransactions.add(transaction);
    store.recordAnswers([transaction]);
    asked.get(transaction)?.resolve(answer);
    asked.delete(transaction);
    const waiters = awaitingAnswer.get(transaction);
    awaitingAnswer.delete(transaction);
    waiters?.forEach((wake) => wake());
  };

  const awaitAnswer = (transaction: Transaction, within?: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      if (recordedTransactions.has(transaction)) return resolve(true);
      const waiters = awaitingAnswer.get(transaction) ?? new Set<() => void>();
      const settle = (wasAnswered: boolean) => () => {
        clearTimeout(timer);
        waiters.delete(answer);
        if (waiters.size === 0) awaitingAnswer.delete(transaction);
        resolve(wasAnswered);
      };
      const answer = settle(true);
      const timer = within === undefined ? undefined : setTimeout(settle(false), within);
      waiters.add(answer);
      awaitingAnswer.set(transaction, waiters);
    });

  const finalAnswer = (transaction: Transaction): Promise<Response> => {
    const already = asked.get(transaction);
    if (already !== undefined) return already.promise;
    let settle!: { resolve: (answer: Response) => void; reject: (reason: unknown) => void };
    const promise = new Promise<Response>((resolve, reject) => (settle = { resolve, reject }));
    asked.set(transaction, { promise, ...settle });
    // Not everybody who saves something wants to know what became of it.
    promise.catch(() => undefined);
    return promise;
  };
  const giveUp = (transaction: Transaction, reason: unknown) => {
    asked.get(transaction)?.reject(reason);
    asked.delete(transaction);
  };

  return { answeredTransactions: recordedTransactions, recordAnswer, awaitAnswer, finalAnswer, giveUp };
};

/** What `createArrivals` hands back. */
export type Arrivals = {
  /** Let go of anybody whose entry the server has now answered for. */
  releaseArrived: () => void;
  /**
   * Settles once the server has heard of `entry` -- or once waiting has gone
   * on long enough to be its own answer.
   *
   * WHAT THIS IS FOR. An entry is minted here and shows in the tree at once,
   * and the transaction that tells the server about it goes out through the
   * outbox. Anything that asks the SERVER about that entry in the gap between
   * those two gets a truthful 404, and asking for its document or its room's
   * token is exactly such a thing.
   *
   * IT GIVES UP AND GOES ANYWAY rather than waiting for ever. An entry whose
   * create was refused is never confirmed, and a promise that never settles
   * would swap a visible failure for one that hangs in "opening" with nothing
   * in the console.
   */
  awaitArrival: (entry: Id, within?: number) => Promise<void>;
};

/**
 * Waiting for entries to exist on the server. `isKnown` is whether the
 * confirmed map holds one now; `releaseArrived` is called whenever that map
 * changes.
 */
export const createArrivals = (isKnown: (entry: Id) => boolean): Arrivals => {
  /**
   * Everybody waiting for the server to have heard of an entry at all.
   *
   * WHY NOT `listeners`. The obvious place to wait is the change feed, and it
   * is the wrong one: `recompute` announces the difference between the view
   * that was showing and the one now showing, and a create being CONFIRMED
   * usually changes neither -- the entry has been in the view optimistically
   * since the moment it was minted. So the one event this needs to hear is
   * precisely the one the feed is designed not to mention. Hung off `applyEvent`
   * instead (both in `workspace.ts`), which runs for every stream event
   * whether or not it moved anything a consumer can see.
   */
  const awaitingEntry = new Map<Id, Set<() => void>>();

  const releaseArrived = () => {
    for (const [entry, waiters] of awaitingEntry) {
      if (!isKnown(entry)) continue;
      awaitingEntry.delete(entry);
      waiters.forEach((wake) => wake());
    }
  };

  const awaitArrival = (entry: Id, within = 30_000): Promise<void> =>
    new Promise<void>((resolve) => {
      if (isKnown(entry)) return resolve();

      const waiters = awaitingEntry.get(entry) ?? new Set<() => void>();
      const settle = () => {
        clearTimeout(timer);
        waiters.delete(settle);
        if (waiters.size === 0) awaitingEntry.delete(entry);
        resolve();
      };
      const timer = setTimeout(settle, within);
      waiters.add(settle);
      awaitingEntry.set(entry, waiters);
    });

  return { releaseArrived, awaitArrival };
};
