/**
 * Waiting for the server to have heard of something, for so long and no
 * longer.
 *
 * Two things are waited on. An answer to one of this client's own
 * transactions (`answering`): a snapshot naming a write waits for it, because
 * one that overtook the write would name a version the server has not got
 * yet. And an entry existing at all (`arriving`): a room is opened the moment
 * a file is, and the server answers for an entry minted a moment ago with a
 * truthful 404. Both give up in the end and go anyway. `connect`
 * (`workspace.ts`) makes one of each and lets them go as answers and events
 * arrive; they are tested through it (`connect.snapshot`, `connect.room`).
 */
import type { Id, Transaction } from "./contract";
import type { Kept } from "./kept";

/** What `answering` hands back. */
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
  recorded: Set<Transaction>;
  /** The server answered `transaction`: write it down, and let go of anybody waiting for it. */
  answered: (transaction: Transaction) => void;
  /**
   * Settles once the server has answered `transaction`, however it ruled --
   * or once `within` has passed. Resolves to which of the two it was.
   */
  heard: (transaction: Transaction, within: number) => Promise<boolean>;
};

/**
 * The answers this client has had to its own transactions, starting from
 * those a previous page load wrote down (`Restored.recorded`), and anybody
 * waiting for one. Each answer is written down through `store`.
 */
export const answering = (store: Kept, transactions: Iterable<Transaction>): Answers => {
  const recordedTransactions = new Set<Transaction>(transactions);

  /** Everybody waiting for the server to answer one of this client's own. */
  const awaitingAnswer = new Map<Transaction, Set<() => void>>();

  const answered = (transaction: Transaction) => {
    recordedTransactions.add(transaction);
    store.answered([transaction]);
    const waiting = awaitingAnswer.get(transaction);
    awaitingAnswer.delete(transaction);
    waiting?.forEach((heard) => heard());
  };

  const heard = (transaction: Transaction, within: number): Promise<boolean> =>
    new Promise<boolean>((settled) => {
      if (recordedTransactions.has(transaction)) return settled(true);
      const waiting = awaitingAnswer.get(transaction) ?? new Set<() => void>();
      const settle = (was: boolean) => () => {
        clearTimeout(timer);
        waiting.delete(answer);
        if (waiting.size === 0) awaitingAnswer.delete(transaction);
        settled(was);
      };
      const answer = settle(true);
      const timer = setTimeout(settle(false), within);
      waiting.add(answer);
      awaitingAnswer.set(transaction, waiting);
    });

  return { recorded: recordedTransactions, answered, heard };
};

/** What `arriving` hands back. */
export type Arrivals = {
  /** Let go of anybody whose entry the server has now answered for. */
  arrivals: () => void;
  /**
   * Settles once the server has heard of `entry` -- or once waiting has gone
   * on long enough to be its own answer.
   *
   * WHAT THIS IS FOR. An entry is minted here and shows in the tree at once,
   * and the transaction that tells the server about it goes out through the
   * outbox. Anything that asks the SERVER about that entry in the gap between
   * those two gets a truthful 404, and opening a room is exactly such a thing:
   * `POST /rooms/{entry}` answers "no such entry in this workspace", `open`
   * rejects, and nothing ever tries again -- so a file made a moment ago is
   * stuck unshared for as long as it stays open, while its content saves
   * perfectly well through the ordinary route.
   *
   * IT GIVES UP AND GOES ANYWAY rather than waiting for ever. An entry whose
   * create was refused is never confirmed, and a promise that never settles
   * would swap a visible failure for a room that hangs in "opening" with
   * nothing in the console. Going ahead after the wait means the worst case is
   * exactly the behavior this replaced: one 404, logged, once.
   */
  knownToTheServer: (entry: Id, within?: number) => Promise<void>;
};

/**
 * Waiting for entries to exist on the server. `known` is whether the
 * confirmed map holds one now; `arrivals` is called whenever that map
 * changes.
 */
export const arriving = (known: (entry: Id) => boolean): Arrivals => {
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

  const arrivals = () => {
    for (const [entry, waiting] of awaitingEntry) {
      if (!known(entry)) continue;
      awaitingEntry.delete(entry);
      waiting.forEach((there) => there());
    }
  };

  const knownToTheServer = (entry: Id, within = 30_000): Promise<void> =>
    new Promise<void>((there) => {
      if (known(entry)) return there();

      const waiting = awaitingEntry.get(entry) ?? new Set<() => void>();
      const settle = () => {
        clearTimeout(timer);
        waiting.delete(settle);
        if (waiting.size === 0) awaitingEntry.delete(entry);
        there();
      };
      const timer = setTimeout(settle, within);
      waiting.add(settle);
      awaitingEntry.set(entry, waiting);
    });

  return { arrivals, knownToTheServer };
};
