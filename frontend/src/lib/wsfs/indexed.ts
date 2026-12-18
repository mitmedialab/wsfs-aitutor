/**
 * The durable outbox: IndexedDB, one database, everything scoped by workspace.
 *
 * Three stores, and the split is the point. `queued` holds the rows of
 * pointers -- what was asked for and has not been answered. `answers` holds
 * the three things a snapshot cannot speak to. `bytes` holds the payloads
 * those rows point at, under their own digests.
 *
 * A ROW PER TRANSACTION, not a document per workspace. Two tabs share this
 * storage, and each appends and removes its own rows without either of them
 * reading a whole outbox and writing back a version that forgot the other's
 * work. Nothing here assumes the tab that finds a row is the tab that wrote it.
 */
import { asText, digestOf, type Digest, type Store } from "./bytes";
import type { Id, Transaction } from "./contract";
import { collectDigests, type StorageTrouble, type OutboxStore, type RestoredOutbox } from "./kept";
import {
  alone,
  isCrowded,
  headroom,
  sweep,
  type Reclamation,
  type Sweepable,
} from "./reclaim";
import type { Entry } from "./outbox";

const DATABASE = "wsfs";
const VERSION = 2;

const QUEUED_STORE = "queued";
const ANSWERS = "answers";
const BYTES = "bytes";

const WORKSPACE = "workspace";

/** Scoped by construction: no key can be formed without naming its workspace. */
const toKey = (workspace: Id, id: string) => `${workspace}:${id}`;

type QueuedRow = {
  key: string;
  workspace: Id;
  transaction: Transaction;
  entry: Entry;
};
type Answer = { key: string; workspace: Id; transaction: Transaction };
type Bytes = {
  key: string;
  workspace: Id;
  digest: Digest;
  bytes: Uint8Array;
  /**
   * When these bytes were written, as milliseconds since the epoch.
   *
   * DURABLE, and that is the point: a payload is stored before the row that
   * names it, so there is always a moment when it looks like garbage. The
   * in-memory guard that covers that moment is TAB-LOCAL, so a sweep in one
   * tab cannot see that another stored bytes a moment ago and has not
   * captured the row yet. A timestamp on the row is a fact both tabs read.
   *
   * Absent on rows written before this was added, which reads as "older than
   * any sweep" -- correct, because they are.
   */
  at?: number;
};

const promisify = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/** Settles once a transaction has COMMITTED -- a quota can refuse it at commit. */
const awaitCommit = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("the write was aborted"));
  });

const openDatabase = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined")
      return reject(
        new Error(
          "IndexedDB is unavailable, so a queue cannot outlive the page. " +
            "Connect with `bytes: inMemory()` and no `outboxStore` to accept that, " +
            "knowing unsent work dies with the tab.",
        ),
      );
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const name of [QUEUED_STORE, ANSWERS, BYTES]) {
        if (database.objectStoreNames.contains(name)) continue;
        database
          .createObjectStore(name, { keyPath: "key" })
          .createIndex(WORKSPACE, WORKSPACE, { unique: false });
      }
    };
    /**
     * A version change waits for every other tab to let go of the old one,
     * and without this it waits FOR EVER -- silently, with no error and no
     * timeout, so the app simply never finishes opening. Saying so is the
     * least this can do; the tab that is blocking is the user's own.
     */
    request.onblocked = () =>
      reject(
        new Error(
          "This workspace is open in another tab running an older version. " +
            "Close it, or reload it, and this one will finish opening.",
        ),
      );
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const everythingIn = <T>(
  database: IDBDatabase,
  store: string,
  workspace: Id,
): Promise<T[]> =>
  promisify(
    database
      .transaction(store, "readonly")
      .objectStore(store)
      .index(WORKSPACE)
      .getAll(IDBKeyRange.only(workspace)),
  ) as Promise<T[]>;

/** Wall clock, in one place, so a test can hold it still. */
/**
 * Milliseconds since the epoch, FINER THAN ONE: `forget` keeps bytes stored
 * after it was asked, and a put and a forget a tab apart land in the same
 * millisecond often enough to matter. Still the epoch, so every tab -- and the
 * sweep, reading rows written before this -- can compare it.
 */
const now = () =>
  typeof performance !== "undefined" && typeof performance.timeOrigin === "number"
    ? performance.timeOrigin + performance.now()
    : Date.now();

const isFull = (reason: unknown) =>
  reason instanceof Error &&
  (reason.name === "QuotaExceededError" || /quota/i.test(reason.message));

const troubleFrom = (reason: unknown): StorageTrouble =>
  isFull(reason)
    ? {
        message: "there is no room left to write down work that has not been sent",
        full: true,
      }
    : {
        message:
          "work that has not been sent is not being written down: " +
          (reason instanceof Error ? reason.message : String(reason)),
        full: false,
      };

/**
 * Whether the browser may clear this origin's storage to make room.
 *
 * Asked WITHOUT prompting. Storage a browser is willing to evict is storage
 * the outbox can be evicted from, and the answer is worth knowing even where
 * nothing is going to be done about it.
 */
export const evictable = async (): Promise<boolean> => {
  try {
    return !((await navigator.storage?.persisted?.()) ?? false);
  } catch {
    return true;
  }
};

/**
 * Ask the browser not to clear this origin's storage.
 *
 * SEPARATE FROM `persistenceMechanism`, and deliberately, because in some browsers this
 * shows the user a permission prompt -- and a library that made one appear as
 * a side effect of opening a queue would be deciding something that is not
 * its to decide. Call it at a moment that makes sense to the person looking
 * at the screen. Answers whether it worked; false is not an error, it is a
 * browser saying no.
 */
export const requestPersistence = async (): Promise<boolean> => {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
};

/**
 * One workspace's durable outbox, open: hand `bytes`, `outboxStore` and `restoredOutbox`
 * to `connect`, and watch `readTrouble` and `reclamation` to tell the user when
 * their work is not reaching the disk. Opened by {@link persistenceMechanism}.
 */
export type Persistence = {
  /** Queued payloads, by digest. `Options.bytes`. */
  bytes: Store;
  /** Where the queue is written down as it changes. `Options.outboxStore`. */
  outboxStore: OutboxStore;
  /** What the queue held when this workspace was last open here. `Options.restoredOutbox`. */
  restoredOutbox: RestoredOutbox;
  /**
   * Whether the queue is actually reaching the disk, and what is wrong if not.
   *
   * `undefined` means it is. Anything else means work is being kept only in
   * memory, which is the one thing this module exists to prevent -- so it is
   * answered rather than logged, and `watch` says when it changes.
   */
  readTrouble: () => StorageTrouble | undefined;
  /**
   * Be told when `readTrouble` or `reclamation` may have changed. Returns the
   * unsubscribe.
   */
  watch: (onChange: () => void) => () => void;
  /**
   * Settles once everything asked for so far has reached the disk.
   *
   * The queue's own writes are fire-and-forget, because the copy in memory is
   * already right and making the outbox wait on a disk would pay at the wrong
   * time. That is fine while the page lives and wrong at the moment it stops:
   * a teardown that CAN wait -- a panel closing, a workspace being put away,
   * a tab reloading itself -- and does not, throws away answers that were on
   * their way. A tab that is killed cannot wait, and that is inherent; one
   * that is closing tidily has no excuse.
   */
  flush: () => Promise<void>;
  /**
   * What the last pass at making room found, and whether one is running.
   *
   * Reported through the same `watch` as `readTrouble`, because a consumer is
   * watching one thing: whether the work it is holding is safe.
   */
  reclamation: () => Reclamation;
  /** Make room now. Answers what it found; one pass at a time, per origin. */
  reclaim: () => Promise<Reclamation>;
  /**
   * Every workspace with unsent work written down here.
   *
   * A queue is drained by the stream of the workspace it belongs to, and a
   * client follows one workspace at a time -- so work queued somewhere the
   * user has navigated away from waits, correctly, for them to come back.
   * This is what lets a consumer say so rather than leaving it silent.
   */
  listWaitingWorkspaces: () => Promise<Id[]>;
};

/**
 * Open the durable outbox for one workspace and read back what it holds.
 *
 * Awaited once, before `connect`, because a client that started serving reads
 * and then discovered it had queued work would have shown a view that was
 * missing its own.
 */
export const persistenceMechanism = async (
  workspace: Id,
  /** How long after a failed write to try it again with nothing else to do. */
  { retryMs = 5_000 }: { retryMs?: number } = {},
): Promise<Persistence> => {
  const database = await openDatabase();

  /**
   * One chain, and everything that WRITES or reads-to-decide is on it.
   *
   * The queue in memory is already right, so no caller waits for a disk --
   * but the order matters between two of these. Evicting a queued write hands
   * the digest it was holding to the chained write behind it, and the byte
   * store then asks what is still referenced. Ask that before the hand-over
   * has landed and the answer is "nothing", the bytes go, and the delta
   * behind them can never be read back. That is not hypothetical: it is what
   * happened, in both browsers, the first time a real store was underneath.
   */
  let writeChain: Promise<unknown> = Promise.resolve();
  let currentTrouble: StorageTrouble | undefined;
  const watchers = new Set<() => void>();

  const setTrouble = (trouble: StorageTrouble | undefined) => {
    const before = currentTrouble?.message;
    currentTrouble = trouble;
    if (before !== trouble?.message)
      for (const watcher of [...watchers]) watcher();
    /**
     * A store that has just said it is FULL is the one moment worth sweeping
     * without waiting to be asked -- and the last moment at which sweeping
     * can still help, because everything after this needs room to work in.
     */
    if (trouble?.full === true) void reclaim();
  };

  /**
   * Every failure is caught, and NONE is swallowed.
   *
   * This used to end `.catch(() => undefined)`, which meant a full disk, a
   * blocked store or a browser clearing site data made the queue stop being
   * durable in total silence -- the client went on looking exactly like one
   * that was safe. The chain still has to survive a failure, or one bad write
   * would stop every later one; what changed is that somebody is told.
   */
  /**
   * Row writes not yet on disk: the newest asked for each row, a delete
   * written as no value.
   *
   * A FAILED WRITE IS OWED, NOT FORGOTTEN. Fire-and-forget used to mean
   * exactly that: a row whose write failed was in the queue in memory and in
   * no later page load, and the next write that landed said all was well
   * over the top of it. Now every step on the chain first pays what is owed,
   * and the trouble is only taken back once nothing is.
   *
   * The newest per row, so that paying late cannot undo something asked for
   * since: a row that failed to be written and was then evicted is deleted,
   * not brought back. And paid in ONE transaction, so an eviction and the
   * amendment it made to the write behind it still land together.
   */
  type Debt = { store: string; key: string; value?: QueuedRow | Answer };
  const debts = new Map<string, Debt>();

  const repay = async () => {
    if (debts.size === 0) return;
    const batch = [...debts.entries()];
    const transaction = database.transaction([QUEUED_STORE, ANSWERS], "readwrite");
    const commit = awaitCommit(transaction);
    try {
      for (const [, { store, key, value }] of batch) {
        const into = transaction.objectStore(store);
        if (value === undefined) into.delete(key);
        else into.put(value);
      }
    } catch (reason) {
      commit.catch(() => undefined);
      transaction.abort();
      throw reason;
    }
    await commit;
    for (const [id, one] of batch) if (debts.get(id) === one) debts.delete(id);
  };

  /** With nothing else coming along to pay it, a debt is retried on its own. */
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryLater = () => {
    if (retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (debts.size > 0) void inOrder(async () => undefined);
    }, retryMs);
  };

  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const step = async () => {
      await repay();
      return work();
    };
    const mine = writeChain.then(step, step);
    writeChain = mine.then(
      () => {
        if (debts.size === 0) setTrouble(undefined);
      },
      (reason) => {
        setTrouble(troubleFrom(reason));
        retryLater();
      },
    );
    return mine;
  };

  const owe = (rows: Debt[]) => {
    for (const one of rows) debts.set(`${one.store}|${one.key}`, one);
    void inOrder(async () => undefined);
  };

  const put = (store: string, value: QueuedRow | Answer) => {
    maybeReclaim();
    owe([{ store, key: value.key, value }]);
  };

  const queuedRows = await everythingIn<QueuedRow>(database, QUEUED_STORE, workspace);
  const answers = await everythingIn<Answer>(database, ANSWERS, workspace);

  const row = (entry: Entry): QueuedRow => ({
    key: toKey(workspace, entry.request.transaction),
    workspace,
    transaction: entry.request.transaction,
    entry,
  });

  const durableStore: OutboxStore = {
    /**
     * ONE IndexedDB transaction, which is what makes it indivisible. The
     * amendment an eviction makes to the write behind it is the only thing
     * standing between that write and bytes it can no longer name, so it must
     * not be possible to observe the removal without it.
     */
    recordChange: ({ entries = [], removals = [] }) =>
      owe([
        ...entries.map((entry) => {
          const value = row(entry);
          return { store: QUEUED_STORE, key: value.key, value };
        }),
        ...removals.map((one) => ({ store: QUEUED_STORE, key: toKey(workspace, one) })),
      ]),
    recordAnswers: (transactions) => {
      for (const transaction of transactions)
        put(ANSWERS, {
          key: toKey(workspace, transaction),
          workspace,
          transaction,
        });
    },
  };

  /**
   * When each digest was last stored.
   *
   * A release is decided from what the queue held when it was ASKED for, and
   * it runs later. Between the two, the same bytes can be stored again --
   * routinely, because the store is content-addressed and identical text
   * hashes to one place. Deleting them then would take bytes a live entry has
   * just claimed, and the entry that named them would come back unreadable.
   */
  let tick = 0;
  const stamps = new Map<Digest, number>();

  /**
   * Bytes on their way in. A write's ROW is captured before its bytes are
   * stored (see `put`), and between the two the row is in the queue for
   * anybody to read: a room reconciling asks for the text of a version just
   * queued, a reconnect presents the queue. Read in that moment, the bytes
   * were "lost" -- the write was dropped, and the room's read threw. A read
   * of bytes that are being stored waits for them. Under load the moment is
   * long: the store's work is one line, and a `forget` reads every row.
   */
  const arrivals = new Map<Digest, Promise<unknown>>();

  const readRow = async (digest: Digest) => {
    await arrivals.get(digest)?.catch(() => undefined);
    return (await promisify(
      database
        .transaction(BYTES, "readonly")
        .objectStore(BYTES)
        .get(toKey(workspace, digest)),
    )) as Bytes | undefined;
  };

  const bytes: Store = {
    /**
     * ON THE SAME CHAIN as the rows, which is what makes "the row first, then
     * the bytes" mean anything. Stored the other way round, a tab dying in
     * between leaves bytes that nothing points at -- lost, and undetectably
     * so. This way it leaves a row naming bytes that are not there, which is
     * lost and SAYS so, and `presentQueue` reports it and drops it.
     */
    put: async (content, at) => {
      const digest = at ?? (await digestOf(content));
      const encodedContent =
        typeof content === "string"
          ? new TextEncoder().encode(content)
          : content;
      stamps.set(digest, (tick += 1));
      const arrival = inOrder(() =>
        promisify(
          database
            .transaction(BYTES, "readwrite")
            .objectStore(BYTES)
            .put({
              key: toKey(workspace, digest),
              workspace,
              digest,
              bytes: encodedContent,
              at: now(),
            }),
        ),
      );
      arrivals.set(digest, arrival);
      try {
        await arrival;
      } finally {
        if (arrivals.get(digest) === arrival) arrivals.delete(digest);
      }
      return digest;
    },
    read: async (digest) => (await readRow(digest))?.bytes,
    text: async (digest) => {
      const record = await readRow(digest);
      return record === undefined ? undefined : asText(record.bytes);
    },
    /**
     * Checked against what is WRITTEN DOWN, not against one queue in memory.
     * Another tab on this workspace has its own queue, and its chained writes
     * are deltas against bytes this one is about to call unreferenced.
     */
    forget: (digests) => {
      const candidates = [...digests];
      const ticket = (tick += 1);
      const askTime = now();
      return inOrder(async () => {
        if (candidates.length === 0) return;
        const unstampedDigests = candidates.filter((digest) => (stamps.get(digest) ?? 0) < ticket);
        if (unstampedDigests.length === 0) return;
        /**
         * ONE TRANSACTION, the reading and the deleting both. Another tab on
         * this workspace, holding the same text -- which collaborating tabs
         * do -- stores the same bytes under the same digest. Read in one
         * transaction and deleted in a second, its put could land between
         * the two: the bytes looked old, were deleted just after being stored
         * again, and its write came back unreadable ("a delta against ...,
         * which is no longer readable", in the four-tab storms). Readwrite
         * transactions over the same stores run one at a time across tabs, so
         * inside one the other tab's put lands wholly before or wholly after.
         */
        const transaction = database.transaction([QUEUED_STORE, BYTES], "readwrite");
        const commit = awaitCommit(transaction);
        const rows = (await promisify(
          transaction.objectStore(QUEUED_STORE).index(WORKSPACE).getAll(IDBKeyRange.only(workspace)),
        )) as QueuedRow[];
        const still = collectDigests(rows.map((row) => row.entry));
        const unreferencedDigests = unstampedDigests.filter((digest) => !still.has(digest));
        /**
         * And not stored again SINCE THIS WAS ASKED, by any tab. `stamps` is
         * this tab's; the time on the bytes is what every tab can read.
         */
        const store = transaction.objectStore(BYTES);
        const storedRows = await Promise.all(
          unreferencedDigests.map((digest) => promisify(store.get(toKey(workspace, digest))) as Promise<Bytes | undefined>),
        );
        const releasable = unreferencedDigests.filter((_, n) => (storedRows[n]?.at ?? 0) < askTime);
        await Promise.all(releasable.map((digest) => promisify(store.delete(toKey(workspace, digest)))));
        await commit;
        for (const digest of releasable) stamps.delete(digest);
      });
    },
  };

  /**
   * Everything on this origin, not just this workspace.
   *
   * A sweep decides what is garbage by what NOTHING names, so it has to see
   * every row there is. Reading one workspace's rows and deleting another's
   * payloads on the strength of it is how a sweep destroys a queue.
   */
  const everywhere: Sweepable = {
    listQueuedRows: async () => {
      const rows = (await promisify(
        database.transaction(QUEUED_STORE, "readonly").objectStore(QUEUED_STORE).getAll(),
      )) as QueuedRow[];
      return rows.map((row) => ({
        workspace: row.workspace,
        entry: row.entry,
      }));
    },
    payloads: async () => {
      const rows = (await promisify(
        database.transaction(BYTES, "readonly").objectStore(BYTES).getAll(),
      )) as Bytes[];
      return rows.map((row) => ({
        workspace: row.workspace,
        digest: row.digest,
        size: row.bytes.byteLength,
        at: row.at,
      }));
    },
    drop: (of) =>
      inOrder(async () => {
        const store = database
          .transaction(BYTES, "readwrite")
          .objectStore(BYTES);
        await Promise.all(
          of.map(({ workspace: where, digest }) =>
            promisify(store.delete(toKey(where, digest))),
          ),
        );
        for (const { digest } of of) stamps.delete(digest);
      }),
  };

  let reclamation: Reclamation = { phase: "idle" };
  let currentSweep: Promise<Reclamation> | undefined;

  const setReclamation = (state: Reclamation) => {
    reclamation = state;
    for (const watcher of [...watchers]) watcher();
  };

  const reclaim = (): Promise<Reclamation> =>
    (currentSweep ??= (async () => {
      setReclamation({ phase: "sweeping" });
      try {
        return await alone(
          () => sweep(everywhere, headroom, now),
          /** Another tab has it; its answer is the one that counts. */
          reclamation,
        );
      } finally {
        currentSweep = undefined;
      }
    })().then((verdict) => (setReclamation(verdict), verdict)));

  /**
   * Measured rather than waited for.
   *
   * Reacting to a store that has already refused is reacting too late: at that
   * point there may not be room to write down what a sweep decided. So the
   * counter checks occasionally -- often enough to notice a store filling up,
   * rarely enough to stay off the hot path.
   */
  let writeCount = 0;
  const EVERY = 64;
  const maybeReclaim = () => {
    if ((writeCount += 1) % EVERY !== 0) return;
    headroom().then((room) => {
      if (isCrowded(room)) reclaim();
    });
  };

  return {
    bytes,
    outboxStore: durableStore,
    readTrouble: () => currentTrouble,
    watch: (onChange) => (watchers.add(onChange), () => watchers.delete(onChange)),
    flush: async () => {
      await writeChain;
    },
    reclamation: () => reclamation,
    reclaim,
    restoredOutbox: {
      entries: queuedRows.map((row) => row.entry),
      answeredTransactions: answers.map((row) => row.transaction),
    },
    listWaitingWorkspaces: async () => {
      const rows = (await promisify(
        database.transaction(QUEUED_STORE, "readonly").objectStore(QUEUED_STORE).getAll(),
      )) as QueuedRow[];
      return [...new Set(rows.map((row) => row.workspace))];
    },
  };
};

/**
 * Told whenever the outbox's hold on the disk changes: `issue` is undefined
 * while work is reaching the disk, and `reclamation` is the last pass at making
 * room.
 */
export type OnPersistenceChange = (
  issue: StorageTrouble | undefined,
  reclamation: Reclamation,
) => void;

/**
 * Open this workspace's durable outbox, ask the browser not to evict it, and
 * make room in it if the last visit left it full.
 *
 * Resolves to the open `database`, whose `bytes`, `outboxStore` and `restoredOutbox` go to
 * `connect`, and `unwatch`, which stops `onChange`.
 */
export const startPersistence = async (
  workspace: Id,
  onChange: OnPersistenceChange,
) => {
  const database = await persistenceMechanism(workspace);
  requestPersistence();
  const unwatch = database.watch(() =>
    onChange(database.readTrouble(), database.reclamation()),
  );
  /**
   * Once at startup, because a store that filled up during the last visit
   * is still full at the start of this one and nothing else would notice
   * until the first write failed.
   */
  database.reclaim();
  return { database, unwatch };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  bytesAcrossALoad,
  evictableWhen,
  flushWhileHashing,
  forgetAcrossTabs,
  inMintOrder,
  writeToFullStore,
  refusePayload,
  requestPersistenceWhen,
  evictWhileOwed,
  recoverFromFailure,
  recoverAlone,
  openWhen,
  reloadQueue,
  useTwoWorkspaces,
  startPage,
  troubleWhen,
  twoTabs,
  upgradeDatabase,
  readWhileStoring,
  forgetRacingAnotherTab,
} from "./indexed.harness";

declare namespace evictable {
  /** asked without prompting; a browser that will not say is one that may evict */
  export type Cases = Table<
    typeof evictableWhen,
    [
      [args: [persistent: "yes"], expected: false],
      [args: [persistent: "no"], expected: true],
      [args: [persistent: "nothing"], expected: true],
      [args: [persistent: "throws"], expected: true],
    ]
  >;
}

declare namespace requestPersistence {
  /** false is not an error, it is a browser saying no -- and so is a browser that cannot be asked */
  export type Cases = Table<
    typeof requestPersistenceWhen,
    [
      [args: [grant: "yes"], expected: true],
      [args: [grant: "no"], expected: false],
      [args: [grant: "nothing"], expected: false],
      [args: [grant: "throws"], expected: false],
    ]
  >;
}

declare namespace persistenceMechanism {
  /**
   * WHAT THIS MODULE IS FOR: the queue outlives the page. What the next page
   * load is handed is every row written and not since gone, each one whole,
   * and every answer. An eviction's amendment lands with its removal -- the
   * write behind it comes back holding the digest it was handed, or it would
   * be a delta against bytes nothing can name.
   */
  export type AcrossALoad = Expect<
    Invoke<typeof reloadQueue, []>,
    "=",
    { entries: ["TX-2", "TX-3"]; amendedBasis: "D-1"; whole: true; answeredTransactions: ["TX-0", "TX-1"] }
  >;

  /**
   * The queue comes back in TRANSACTION order, not the order it was written
   * down in: rows are read by key, and the key ends in the transaction. That
   * is the order the work was asked for only because a transaction is a
   * UUIDv7 (`identity.ts`), whose lowercase hex sorts as the millisecond it
   * was minted -- and the outbox restores exactly the order it is handed.
   */
  export type InMintOrder = Expect<Invoke<typeof inMintOrder, []>, "=", [0, 1, 2]>;

  /**
   * Scoped by construction. One transaction id in two workspaces is two
   * rows; neither workspace reads the other's queue, answers or bytes. But
   * `listWaitingWorkspaces` looks at the whole origin -- it exists to say where unsent work
   * is that the client is not following -- and stops naming a workspace once
   * its last row is gone.
   */
  export type WorkspaceScope = Expect<
    Invoke<typeof useTwoWorkspaces, []>,
    "=",
    {
      entries: ["E-1"];
      answeredTransactions: ["TX-A"];
      othersBytes: undefined;
      waitingWorkspaces: ["W-1", "W-2"];
      waitingAfterDrain: ["W-1"];
    }
  >;

  /**
   * A ROW PER TRANSACTION. Two tabs on one workspace append and remove their
   * own rows -- and one removes a row the other wrote -- without either
   * writing back a version of the outbox that forgot the other's work.
   */
  export type TwoTabs = Expect<Invoke<typeof twoTabs, []>, "=", ["TX-2", "TX-3"]>;

  /**
   * The payloads the rows point at outlive the page too, under their sha256
   * -- text and binary alike -- and a digest nothing stored is `undefined`,
   * not an error.
   */
  export type BytesAcrossALoad = Expect<
    Invoke<typeof bytesAcrossALoad, []>,
    "=",
    { isContentAddressed: true; text: "print('hi')"; binary: [0, 1, 255]; missing: undefined }
  >;

  /**
   * `forget` is checked against what is WRITTEN DOWN, not against this tab's
   * queue: bytes another tab's row still names are kept, because its chained
   * writes are deltas against them. What nothing names goes -- in this
   * workspace only; the same bytes stored by another are another payload.
   */
  export type ReleasedBytes = Expect<
    Invoke<typeof forgetAcrossTabs, []>,
    "=",
    { namedPayload: "named by the other tab"; unnamedPayload: undefined; elsewhere: "named by nobody" }
  >;

  /**
   * A refused write is NEVER quiet: it is the one failure that degrades into
   * "kept nowhere". Quota is called out by name -- under either name a browser
   * gives it -- because it is the one a person can act on, and a store that
   * has just said it is full is swept at once, without being asked. Anything
   * else is said as itself.
   */
  export type Trouble = Table<
    typeof troubleWhen,
    [
      [
        args: [reason: "quota by name"],
        expected: {
          message: "there is no room left to write down work that has not been sent";
          full: true;
          swept: true;
        },
      ],
      [
        args: [reason: "quota by message"],
        expected: {
          message: "there is no room left to write down work that has not been sent";
          full: true;
          swept: true;
        },
      ],
      [
        args: [reason: "other"],
        expected: {
          message: "work that has not been sent is not being written down: the disk is on fire";
          full: false;
          swept: false;
        },
      ],
      [
        args: [reason: "not an error"],
        expected: {
          message: "work that has not been sent is not being written down: gone";
          full: false;
          swept: false;
        },
      ],
    ]
  >;

  /**
   * Caught, not swallowed, and not fatal. One bad write does not stop the
   * ones behind it; `flush` still settles; and the watcher hears the
   * trouble start and end, once each -- not once per write.
   *
   * And the row that failed is NOT LOST: it is owed, and the next write
   * pays it before its own. This used to end with TX-1 in memory and in no
   * page load after this one, while `readTrouble` said all was well.
   */
  export type Recovery = Expect<
    Invoke<typeof recoverFromFailure, []>,
    "=",
    { after: undefined; notifications: 2; landedRows: ["TX-1", "TX-2", "TX-3"] }
  >;

  /**
   * With nothing written after it, a failed row is retried on its own, and
   * the trouble is said until then -- not taken back by anything else.
   */
  export type RecoveryAlone = Expect<
    Invoke<typeof recoverAlone, []>,
    "=",
    {
      before: "work that has not been sent is not being written down: the disk is on fire";
      after: undefined;
      landedRows: ["TX-1"];
    }
  >;

  /**
   * Paying late cannot undo what was asked since: a row that failed to be
   * written and was then evicted is deleted, not brought back.
   */
  export type EvictionWhileOwed = Expect<
    Invoke<typeof evictWhileOwed, []>,
    "=",
    { after: undefined; landedRows: ["TX-2"] }
  >;

  /**
   * A payload goes through the same chain as the rows, so a refused one is
   * said in the same place -- and its `put` fails, so the caller does not go
   * on to write a row naming bytes that are not there.
   */
  export type PayloadRefused = Expect<
    Invoke<typeof refusePayload, []>,
    "=",
    {
      outcome: "refused: the disk is on fire";
      message: "work that has not been sent is not being written down: the disk is on fire";
    }
  >;

  /**
   * Opening refuses LOUDLY rather than falling back. With no IndexedDB there
   * is no quiet in-memory substitute: the error says how to choose one
   * knowingly. A database a later build upgraded is refused by the browser.
   * And a tab holding the old version open, which would otherwise make this
   * one wait for ever in silence, is named as the cause.
   */
  export type Refusal = Table<
    typeof openWhen,
    [
      [
        args: [state: "missing"],
        "startsWith",
        "Error: IndexedDB is unavailable, so a queue cannot outlive the page.",
      ],
      [args: [state: "newer"], "startsWith", "VersionError"],
      [
        args: [state: "blocked"],
        "startsWith",
        "Error: This workspace is open in another tab running an older version.",
      ],
    ]
  >;

  /**
   * An upgrade ADDS what is missing and keeps what is there: rows written by
   * the build before survive the version change, and the stores it did not
   * have work once it has them.
   */
  export type Upgrade = Expect<
    Invoke<typeof upgradeDatabase, []>,
    "=",
    { entries: ["TX-1"]; answeredTransactions: ["TX-0"]; bytes: "after the upgrade" }
  >;

  /**
   * Measured rather than waited for: every 64th write asks the browser how
   * full the origin is, and a store past the line is swept before it refuses
   * anything. The verdict is `short` -- what is left is unsent work.
   *
   * ONLY ANSWERS COUNT, which looks wrong. The counter lives in the helper
   * that writes `answers` rows; queue changes and payloads -- the writes that
   * actually fill a disk -- never move it, so 64 of those ask nothing.
   */
  export type Measurement = Expect<
    Invoke<typeof writeToFullStore, []>,
    "=",
    { afterQueueChanges: "idle"; after63Answers: "idle"; after64Answers: "short" }
  >;

  /**
   * `flush` waits for what is ON THE CHAIN, and bytes handed over without
   * their digest join it only once they are hashed -- so a `flush` called
   * in between settles without them: a teardown that waited on it would
   * still lose them. That looks wrong against "everything asked for so
   * far", though every caller today passes the digest it already computed.
   */
  export type FlushWhileHashing = Expect<
    Invoke<typeof flushWhileHashing, []>,
    "=",
    { textWhenFlushed: undefined; once: "still being hashed" }
  >;
}

declare namespace startPersistence {
  /**
   * A page starting sweeps once, because a store that filled up during the
   * last visit is still full now and nothing else would notice until the
   * first write failed. The sweep sees the WHOLE origin: a payload another
   * workspace's dead tab left behind goes, one a row still names stays.
   * `onChange` hears the pass start and what it found, and nothing once
   * unwatched.
   *
   * It also asks the browser to keep the storage, at once -- which looks at
   * odds with `requestPersistence`, kept apart from opening a queue precisely
   * because asking can put a prompt in front of the user.
   */
  export type Startup = Expect<
    Invoke<typeof startPage, []>,
    "=",
    {
      unaskedPhase: "sweeping";
      notifications: [{ safe: true; phase: "sweeping" }, { safe: true; phase: "freed"; freedBytes: 5 }];
      askedToPersist: 1;
      orphan: undefined;
      namedPayload: "still queued";
    }
  >;
}

declare namespace bytesWhileStoring {
  /** bytes read while they are still being stored are waited for, not "lost" -- a room asked for a just-queued version's text, and the write was dropped */
  export type ReadWhileStoring = Expect<Invoke<typeof readWhileStoring, []>, "=", { read: "x = 1\n" }>;
  /** bytes another tab stored after a forget was asked are kept: collaborating tabs hold the same text, so the same digest */
  export type ForgetRacingAnotherTab = Expect<Invoke<typeof forgetRacingAnotherTab, []>, "=", { stillThere: true }>;
}
