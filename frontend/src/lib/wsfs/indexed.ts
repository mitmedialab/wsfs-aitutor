/**
 * The durable outbox: IndexedDB, one database, everything scoped by workspace,
 * and in the app by person too: `workspace` here is what `keepUnder` answers
 * (`kept.ts`).
 *
 * Three stores, and the split is the point. `queued` holds the rows of
 * pointers -- what was asked for and has not been answered. `answers` holds
 * the id of every transaction the server has answered. `bytes` holds the payloads
 * those rows point at, under their own digests.
 *
 * A ROW PER TRANSACTION, not a document per workspace. Two tabs share this
 * storage, and each appends and removes its own rows without either of them
 * reading a whole outbox and writing back a version that forgot the other's
 * work. Nothing here assumes the tab that finds a row is the tab that wrote it.
 *
 * WHAT THE DISK KEEPS TO: everything a row names is there with it. A row names, by
 * digest, every piece that its text is made of (`Entry.basis`), and, by id, the row it
 * was made after (`Entry.after`). No tab knows what the others have written or taken
 * out since it looked, so none writes what it thinks a row says over what is there.
 * The disk changes in three ways alone, each one transaction that reads what is there
 * and works from that:
 *
 *   - A row is ADDED where there is none under its id (`writeRows`), with whatever it
 *     names that is not there: bytes that another tab has let go of, and a row that
 *     another tab has taken out, which is then sent once more under its id.
 *   - Rows are TAKEN OUT (`takeOut`), with the bytes that only they named. A row that
 *     was made after one of them says so no longer, whichever tab wrote it.
 *   - Bytes that no row names are SWEPT (`reclaim.ts`).
 *
 * What a row's text is made of is never rewritten, by anyone.
 *
 * MEMORY FIRST, THE DISK AFTER. What a page queues it can read back at once,
 * whatever the disk is doing, so work is sent just the same from a browser
 * with no IndexedDB, or one whose disk is full, slow or cleared under the
 * page. All that is missing then is the copy a later page would find, and
 * `readTrouble` says so until there is one.
 */
import { asBytes, asText, digestOf, type Digest, type Store } from "./bytes";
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
import { amendBehind, withThoseAhead, type Entry } from "./outbox";
import { hold, release } from "./unsaved";

const DATABASE = "wsfs";
const VERSION = 3;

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
};

const promisify = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

/**
 * Settles once a transaction has COMMITTED -- a quota can refuse it at commit. A request
 * in it that fails aborts it, and only then does it say why.
 */
const awaitCommit = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("the write was aborted"));
  });

/**
 * `work` in one transaction over `stores`, and its answer once that has committed: all of
 * it is done or none. Transactions that write to one store take turns, whichever tab
 * they are of, so what `work` reads is still so when it writes. It may await nothing
 * but the stores.
 */
const inOneTransaction = async <T>(database: IDBDatabase, stores: string[], work: (store: (name: string) => IDBObjectStore) => Promise<T>): Promise<T> => {
  const transaction = database.transaction(stores, "readwrite");
  const commit = awaitCommit(transaction);
  let answer: T;
  try {
    answer = await work((name) => transaction.objectStore(name));
  } catch (reason) {
    // If the browser has aborted it, that is why `work` failed, and `commit` says for what reason.
    try {
      transaction.abort();
    } catch {
      await commit;
    }
    commit.catch(() => undefined);
    throw reason;
  }
  await commit;
  return answer;
};

/**
 * Up to version 2 a row said what its text was a difference from by naming the row in
 * front of it, and that one's bytes once it had gone.
 */
type EarlierEntry = Omit<Entry, "basis"> & { basis?: { after: Transaction; content?: Digest; through?: Digest[] } | Digest[] };

/** `rows` of an earlier version, oldest first, each naming all that its text is made of. */
const namingEverything = (rows: QueuedRow[]): QueuedRow[] => {
  const pieces = new Map<string, Digest[]>();
  return rows.map((one) => {
    const { basis, ...entry } = one.entry as EarlierEntry;
    const madeOf =
      basis === undefined || Array.isArray(basis)
        ? basis
        : basis.content !== undefined
          ? [basis.content, ...(basis.through ?? [])]
          : // No bytes have such a name: a row whose own were lost with the one in front says so.
            (pieces.get(toKey(one.workspace, basis.after)) ?? [basis.after]);
    if (entry.content !== undefined) pieces.set(one.key, [...(madeOf ?? []), entry.content]);
    return { ...one, entry: { ...entry, ...(madeOf === undefined ? {} : { basis: madeOf }) } };
  });
};

const openDatabase = (): Promise<IDBDatabase> =>
  new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined")
      return reject(new Error("IndexedDB is unavailable, so a queue cannot outlive the page"));
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const name of [QUEUED_STORE, ANSWERS, BYTES]) {
        if (database.objectStoreNames.contains(name)) continue;
        database
          .createObjectStore(name, { keyPath: "key" })
          .createIndex(WORKSPACE, WORKSPACE, { unique: false });
      }
      const queued = request.transaction!.objectStore(QUEUED_STORE);
      const reading = queued.getAll();
      reading.onsuccess = () => namingEverything(reading.result as QueuedRow[]).forEach((one) => queued.put(one));
    };
    /**
     * A version change waits for every other tab to let go of the old one,
     * for as long as that takes. Said rather than waited for; the connection
     * this request may still produce belongs to nobody, and is closed.
     */
    let wasBlocked = false;
    request.onblocked = () => {
      wasBlocked = true;
      reject(new Error("This workspace is open in another tab running an older version"));
    };
    request.onsuccess = () => (wasBlocked ? request.result.close() : resolve(request.result));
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

/** `work`, or a refusal once `ms` have gone by without it. */
const within = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Unanswered()), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

class Unanswered extends Error {
  constructor() {
    super("IndexedDB did not answer");
  }
}

/** A connection the browser closed under the page: its data cleared, or a newer version in another tab. */
const isClosed = (reason: unknown) => (reason as Error | undefined)?.name === "InvalidStateError";

const isFull = (reason: unknown) =>
  reason instanceof Error &&
  (reason.name === "QuotaExceededError" || /quota/i.test(reason.message));

/** Said to the person whose work it is; `reason` is for whoever looks into it. */
const troubleFrom = (reason: unknown): StorageTrouble => ({
  message: isFull(reason)
    ? "This computer has no room left to keep a copy of your work"
    : "This browser is not keeping a copy of your work on this computer",
  reason: reason instanceof Error ? reason.message : String(reason),
  full: isFull(reason),
});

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
   * memory: still sent, and gone if the page dies first. So it is answered
   * rather than logged, and `watch` says when it changes.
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
};

/**
 * Open the durable outbox for one workspace and read back what it holds.
 *
 * Awaited once, before `connect`, because a client that started serving reads
 * and then discovered it had queued work would have shown a view that was
 * missing its own.
 *
 * NEVER REJECTS. A disk that cannot be read is no reason to keep somebody out
 * of their files: this answers with an empty queue and says so in
 * `readTrouble`, and goes on trying. What an earlier visit left on that disk
 * stays there for the next visit that can read it.
 */
export const persistenceMechanism = async (
  workspace: Id,
  {
    retryMs = 5_000,
    patienceMs = 10_000,
  }: {
    /** How long after a failed write to try it again with nothing else to do. */
    retryMs?: number;
    /**
     * How long to wait on the disk for any one thing. Long, because a slow
     * computer is common and a disk that never answers is not.
     */
    patienceMs?: number;
  } = {},
): Promise<Persistence> => {
  /**
   * THE CONNECTION CAN GO. A browser closes it when site data is cleared or
   * another tab upgrades the database, and every use of it after that throws.
   * It used to be opened once: everything typed after such a moment was
   * neither written down nor, because its bytes could not be stored, sent.
   */
  let connection: Promise<IDBDatabase> | undefined;
  /** Why the disk is not being asked at all until the next retry. */
  let unreachable: { reason: unknown } | undefined;

  const open = (): Promise<IDBDatabase> => {
    if (connection !== undefined) return connection;
    const opening = openDatabase().then((database) => {
      const closed = () => {
        if (connection === opening) letGo();
      };
      database.onclose = closed;
      database.onversionchange = () => (database.close(), closed());
      return database;
    });
    opening.catch(() => {
      if (connection === opening) connection = undefined;
    });
    return (connection = opening);
  };

  /**
   * The next use opens it afresh, and may find it empty: what this page is
   * holding is to be written again, all of it.
   */
  const letGo = () => {
    void connection?.then((database) => database.close()).catch(() => undefined);
    connection = undefined;
    for (const transaction of rows.keys()) unwritten.add(transaction);
    step();
  };

  /**
   * `work` on the open database, with a second try on a new connection if the
   * one there was turns out to be closed.
   *
   * ONCE UNREACHABLE, LEFT ALONE until the retry timer: each step waiting out
   * a disk that never answers would put the next one further behind for ever.
   */
  const using = async <T>(work: (database: IDBDatabase) => Promise<T>): Promise<T> => {
    if (unreachable !== undefined) throw unreachable.reason;
    let database: IDBDatabase;
    try {
      database = await within(open(), patienceMs);
    } catch (reason) {
      unreachable = { reason };
      throw reason;
    }
    try {
      return await within(work(database), patienceMs);
    } catch (reason) {
      if (reason instanceof Unanswered) {
        unreachable = { reason };
        letGo();
      }
      if (!isClosed(reason)) throw reason;
      letGo();
      return within(work(await within(open(), patienceMs)), patienceMs);
    }
  };

  /**
   * What this page has, whether or not it is on the disk: the rows of its queue, and the
   * bytes they name. All that it reads is read here. The queue's own rows and not copies,
   * so each says at any moment what it was made after.
   */
  const rows = new Map<Transaction, Entry>();
  const payloads = new Map<Digest, Uint8Array>();

  /**
   * What the disk has not been told, or has refused: rows to write, rows to take out and
   * whether each landed, and answers. Each stays until it is on the disk, and the
   * trouble is only taken back once none is left.
   */
  const unwritten = new Set<Transaction>();
  const leaving = new Map<Transaction, boolean>();
  const unrecorded = new Set<Transaction>();
  const isAllDone = () => unwritten.size + leaving.size + unrecorded.size === 0;

  /** One step at a time. No caller waits for it: what is in memory is already right. */
  let writeChain: Promise<void> = Promise.resolve();
  let currentTrouble: StorageTrouble | undefined;
  const watchers = new Set<() => void>();

  const setTrouble = (trouble: StorageTrouble | undefined) => {
    const before = currentTrouble?.message;
    currentTrouble = trouble;
    askBeforeLeaving();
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
   * Take out the rows that are leaving, with the bytes that only they named, and amend
   * those that were made after one of them. As they stand on the disk: another tab may
   * have written one behind a row that this one takes out, and be closed before it
   * hears of it.
   */
  const takeOut = () =>
    using((database) =>
      inOneTransaction(database, [QUEUED_STORE, ANSWERS, BYTES], async (store) => {
        const there = ((await promisify(store(QUEUED_STORE).index(WORKSPACE).getAll(IDBKeyRange.only(workspace)))) as QueuedRow[]).map(({ entry }) => entry);
        const [gone, answered] = [new Map(leaving), [...unrecorded]];
        const isGone = ({ request }: Entry) => gone.has(request.transaction);
        const stillNamed = collectDigests(there.filter((one) => !isGone(one)));
        for (const digest of collectDigests(there.filter(isGone)))
          if (!stillNamed.has(digest)) store(BYTES).delete(toKey(workspace, digest));
        for (const entry of amendBehind(there, [...gone].map(([transaction, landed]) => ({ transaction, landed })))) store(QUEUED_STORE).put(row(entry));
        for (const transaction of gone.keys()) store(QUEUED_STORE).delete(toKey(workspace, transaction));
        for (const transaction of answered) store(ANSWERS).put({ key: toKey(workspace, transaction), workspace, transaction } satisfies Answer);
        return { gone, answered };
      }),
    ).then(({ gone, answered }) => {
      for (const transaction of gone.keys()) leaving.delete(transaction);
      for (const transaction of answered) unrecorded.delete(transaction);
    });

  /**
   * Write down the rows that are not, each with everything it names that is not there.
   * One that is there already stays as it is. One whose bytes this page has not been
   * handed yet waits for them (`bytes.put`).
   */
  const writeRows = () =>
    using((database) =>
      inOneTransaction(database, [QUEUED_STORE, BYTES], async (store) => {
        const keysIn = async (name: string) => new Set(await promisify(store(name).index(WORKSPACE).getAllKeys(IDBKeyRange.only(workspace))));
        const [rowsThere, bytesThere] = await Promise.all([keysIn(QUEUED_STORE), keysIn(BYTES)]);
        // Nothing is awaited from here on, so all of this is of one moment in this page.
        const wanted = [...unwritten].flatMap((transaction) => rows.get(transaction) ?? []);
        const waiting = new Set<Transaction>();
        for (const entry of withThoseAhead(wanted, (one) => rows.get(one), (one) => rowsThere.has(toKey(workspace, one)))) {
          const { transaction } = entry.request;
          const missing = [...collectDigests([entry])].filter((digest) => !bytesThere.has(toKey(workspace, digest)));
          if (missing.some((digest) => !payloads.has(digest)) || waiting.has(entry.after!)) {
            waiting.add(transaction);
            continue;
          }
          store(QUEUED_STORE).put(row(entry));
          for (const digest of missing) store(BYTES).put({ key: toKey(workspace, digest), workspace, digest, bytes: payloads.get(digest)! } satisfies Bytes);
        }
        return wanted.map(({ request }) => request.transaction).filter((one) => !waiting.has(one));
      }),
    ).then((written) => written.forEach((transaction) => unwritten.delete(transaction)));

  /**
   * What the disk has not been told. What leaves goes first, and on its own: a full disk
   * refuses a new row, and this makes room for one. With trouble to take back, the disk
   * is asked even though there is nothing to tell it.
   */
  const settle = async () => {
    if (leaving.size + unrecorded.size > 0) await takeOut();
    if (unwritten.size > 0 || currentTrouble !== undefined) await writeRows();
  };

  /** With nothing else coming along to do it, what failed is tried again on its own. */
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const retryLater = () => {
    if (retryTimer !== undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      unreachable = undefined;
      step();
    }, retryMs);
  };

  /** Work with no copy on disk goes with the page, so the browser asks before the page does. */
  const askBeforeLeaving = () => {
    const isOnlyHere = currentTrouble !== undefined && rows.size > 0;
    (isOnlyHere ? hold : release)(`outbox:${workspace}`);
  };

  const inTrouble = (reason: unknown) => {
    setTrouble(troubleFrom(reason));
    retryLater();
  };

  /**
   * The next step on the chain. Every failure is caught, and NONE is swallowed: it is
   * said (`readTrouble`), and what failed is tried again with the next step, or on its
   * own. Never rejects.
   */
  const step = () => {
    writeChain = writeChain.then(settle).then(() => {
      if (isAllDone()) setTrouble(undefined);
    }, inTrouble);
  };

  const row = (entry: Entry): QueuedRow => ({
    key: toKey(workspace, entry.request.transaction),
    workspace,
    transaction: entry.request.transaction,
    entry,
  });

  const durableStore: OutboxStore = {
    /** An amended row is not written: taking out what it was made after amends it there. */
    recordChange: ({ entries = [], removals = [], landed = false }) => {
      for (const entry of entries) {
        const { transaction } = entry.request;
        if (!rows.has(transaction)) unwritten.add(transaction);
        rows.set(transaction, entry);
      }
      for (const transaction of removals) {
        rows.delete(transaction);
        unwritten.delete(transaction);
        leaving.set(transaction, landed);
      }
      askBeforeLeaving();
      step();
    },
    recordAnswers: (transactions) => {
      for (const transaction of transactions) {
        maybeReclaim();
        unrecorded.add(transaction);
      }
      step();
    },
  };

  const bytes: Store = {
    /**
     * Kept in this page, and written down with the row that names them: the caller
     * captures the row and hands over its bytes in one breath, so both are in the next
     * step.
     */
    put: async (content, at) => {
      const digest = at ?? (await digestOf(content));
      payloads.set(digest, typeof content === "string" ? asBytes(content) : content);
      if (unwritten.size > 0) step();
      return digest;
    },
    read: async (digest) => payloads.get(digest),
    text: async (digest) => {
      const content = payloads.get(digest);
      return content === undefined ? undefined : asText(content);
    },
    /**
     * From this page, those that none of its rows names. On the disk they went with the
     * last row that named them (`takeOut`).
     */
    forget: async (digests) => {
      const named = collectDigests(rows.values());
      for (const digest of digests) if (!named.has(digest)) payloads.delete(digest);
    },
  };

  /**
   * Everything on this origin, not just this workspace.
   *
   * A sweep decides what is garbage by what NOTHING names, so it has to see
   * every row there is. Reading one workspace's rows and deleting another's
   * payloads on the strength of it is how a sweep destroys a queue.
   *
   * One transaction, the reading and the deleting both, so no tab writes a row in
   * between that names what this is about to delete.
   */
  const everywhere: Sweepable = {
    sweepBytes: (split) =>
      using((database) =>
        inOneTransaction(database, [QUEUED_STORE, BYTES], async (store) => {
          const queued = (await promisify(store(QUEUED_STORE).getAll())) as QueuedRow[];
          const stored = ((await promisify(store(BYTES).getAll())) as Bytes[]).map(({ workspace, digest, bytes }) => ({ workspace, digest, size: bytes.byteLength }));
          const found = split(stored, queued);
          for (const { workspace, digest } of found.garbage) store(BYTES).delete(toKey(workspace, digest));
          return found;
        }),
      ),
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
          () => sweep(everywhere, headroom),
          /** Another tab has it; its answer is the one that counts. */
          reclamation,
        );
      } finally {
        currentSweep = undefined;
      }
    })()
      // A disk that cannot be asked has nothing to say about its room; `readTrouble` says the rest.
      .catch((): Reclamation => ({ phase: "idle" }))
      .then((verdict) => (setReclamation(verdict), verdict)));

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

  const [queuedRows, answers, stored] = await using((database) =>
    Promise.all([
      everythingIn<QueuedRow>(database, QUEUED_STORE, workspace),
      everythingIn<Answer>(database, ANSWERS, workspace),
      everythingIn<Bytes>(database, BYTES, workspace),
    ]),
  ).catch((reason): [QueuedRow[], Answer[], Bytes[]] => (inTrouble(reason), [[], [], []]));
  for (const { transaction, entry } of queuedRows) rows.set(transaction, entry);
  const wanted = collectDigests(rows.values());
  for (const one of stored) if (wanted.has(one.digest)) payloads.set(one.digest, one.bytes);

  return {
    bytes,
    outboxStore: durableStore,
    readTrouble: () => currentTrouble,
    watch: (onChange) => (watchers.add(onChange), () => watchers.delete(onChange)),
    flush: () => writeChain,
    reclamation: () => reclamation,
    reclaim,
    restoredOutbox: {
      entries: queuedRows.map((row) => row.entry),
      answeredTransactions: answers.map((row) => row.transaction),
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
  const report = () => onChange(database.readTrouble(), database.reclamation());
  const unwatch = database.watch(report);
  if (database.readTrouble() !== undefined) report();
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
import type { Configure, Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { hearLate, saveInTwoTabs } from "./shared-computer.harness";
import type {
  bytesAcrossALoad,
  evictableWhen,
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
  startPageWithoutADisk,
  troubleWhen,
  twoTabs,
  takeOutWhatTwoName,
  upgradeDatabase,
  upgradeRows,
  readWhileStoring,
  writeAsAnotherTabDeletes,
  letGoOfWhatAnotherTabNeeds,
  hearAfterAnotherTab,
  clearUnderThePage,
  openLate,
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
   * load is handed is every row written and not since gone, each with the bytes
   * its text is made of, and every answer. One that was made after a row that
   * has landed says so, in the change that took that row out.
   */
  export type AcrossALoad = Expect<
    Invoke<typeof reloadQueue, []>,
    "=",
    { entries: ["TX-2", "TX-3"]; follows: "TX-1"; after: undefined; basis: ["D-1"]; bytes: ["one", "two", "three"]; whole: true; answeredTransactions: ["TX-0", "TX-1"] }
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
   * rows; neither workspace reads the other's queue or answers, and bytes that
   * both name stay in one when the other lets go of them.
   */
  export type WorkspaceScope = Expect<
    Invoke<typeof useTwoWorkspaces, []>,
    "=",
    {
      entries: ["E-1"];
      answeredTransactions: ["TX-A"];
      bytes: "in both";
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
   * Bytes go with the last row that names them, which is asked of what is WRITTEN
   * DOWN and not of this tab's queue: another tab's row may name them. In this
   * workspace only; the same bytes stored by another are another payload.
   */
  export type ReleasedBytes = Expect<Invoke<typeof takeOutWhatTwoName, []>, "=", ["W-1:D-SHARED", "W-2:D-ALONE"]>;

  /**
   * A refused write is NEVER quiet: until it lands, the work is in the page
   * alone. Quota is called out by name -- under either name a browser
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
          message: "This computer has no room left to keep a copy of your work";
          reason: "The operation failed.";
          full: true;
          swept: true;
        },
      ],
      [
        args: [reason: "quota by message"],
        expected: {
          message: "This computer has no room left to keep a copy of your work";
          reason: "Exceeded the quota for this origin";
          full: true;
          swept: true;
        },
      ],
      [
        args: [reason: "other"],
        expected: {
          message: "This browser is not keeping a copy of your work on this computer";
          reason: "the disk is on fire";
          full: false;
          swept: false;
        },
      ],
      [
        args: [reason: "not an error"],
        expected: {
          message: "This browser is not keeping a copy of your work on this computer";
          reason: "gone";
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
      before: "the disk is on fire";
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
   * A payload the disk refuses is held and can be read, so the write it
   * belongs to is sent. It lands with ITS ROW or neither does: a next page
   * finding the row alone would say that a change could not be sent.
   */
  export type PayloadRefused = Expect<
    Invoke<typeof refusePayload, []>,
    "=",
    {
      read: "typed";
      reason: "the disk is on fire";
      nextLoad: { entries: []; text: undefined };
      onceRetried: { entries: ["TX-1"]; text: "typed" };
    }
  >;

  /**
   * SITE DATA CLEARED UNDER AN OPEN PAGE, which closes the connection and
   * leaves nothing behind it. What was waiting to be sent -- here from the
   * visit before -- is written down again, and so is what is typed next.
   */
  export type ClearedUnderThePage = Expect<
    Invoke<typeof clearUnderThePage, []>,
    "=",
    {
      read: ["typed before", "typed after"];
      trouble: undefined;
      entries: ["TX-1", "TX-2"];
      texts: ["typed before", "typed after"];
    }
  >;

  /**
   * Opening never fails for the disk's sake. No IndexedDB at all, a database
   * a later build upgraded, a tab holding an older version open, a browser
   * that never answers: each is an empty queue that works from memory, lets
   * go of what is answered, and says why it is not being written down. While
   * something waits in it the browser asks before the page is left.
   */
  export type WithoutADisk = Table<
    typeof openWhen,
    [
      [
        args: [state: "missing"],
        expected: {
          read: "typed";
          reason: "IndexedDB is unavailable, so a queue cannot outlive the page";
          asksBeforeLeaving: [true, false];
          forgotten: undefined;
        },
      ],
      [args: [state: "newer"], expected: { read: "typed"; reason: "VersionError"; asksBeforeLeaving: [true, false]; forgotten: undefined }],
      [
        args: [state: "blocked"],
        expected: {
          read: "typed";
          reason: "This workspace is open in another tab running an older version";
          asksBeforeLeaving: [true, false];
          forgotten: undefined;
        },
      ],
      [
        args: [state: "silent"],
        expected: { read: "typed"; reason: "IndexedDB did not answer"; asksBeforeLeaving: [true, false]; forgotten: undefined },
      ],
    ]
  >;

  /** A disk that answers late is written to from then on, and the trouble is taken back. */
  export type AnswersLate = Expect<
    Invoke<typeof openLate, []>,
    "=",
    { before: "IndexedDB did not answer"; after: undefined; entries: ["TX-1"]; text: "typed" }
  >;

  /**
   * An upgrade ADDS what is missing and keeps what is there: rows written by
   * the build before survive the version change, and the stores it did not
   * have work once it has them.
   */
  export type Upgrade = Expect<
    Invoke<typeof upgradeDatabase, []>,
    "=",
    { entries: ["TX-1", "TX-2"]; answeredTransactions: ["TX-0"]; bytes: "after the upgrade" }
  >;

  /**
   * Rows of version 2 named the row in front for what they were a difference from,
   * and its bytes once it had gone. All read as they did. One whose bytes were lost
   * with the row in front of it still says so.
   */
  export type UpgradedRows = Expect<
    Invoke<typeof upgradeRows, []>,
    "=",
    {
      "W-1": ["one\n", "one\ntwo\n", "one\ntwo\nthree\n"];
      "W-2": ["one\ntwo\n", "one\ntwo\nthree\n"];
      "W-3": ["one\ntwo\nthree\n"];
      "W-4": ["LostBytes"];
    }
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
      isGarbageThere: false;
      namedPayload: "still queued";
    }
  >;
}

declare namespace startPersistence {
  /** Where nothing can be kept the page is told at once, not at the first write that fails. */
  export type SaysSoAtOnce = Expect<
    Invoke<typeof startPageWithoutADisk, []>,
    "=",
    ["This browser is not keeping a copy of your work on this computer"]
  >;
}

declare namespace persistenceMechanism {
  /**
   * TWO TABS OF ONE PERSON, each with saves of one file waiting behind one
   * another, some of the same text: every save reaches the server as it was
   * typed, no tab takes one for lost, and nothing is left on the disk. A snapshot
   * taken in each names the last save made there, and its run is kept. Whichever
   * comes back first, or if one is closed and a third finds what both left.
   */
  export type SavesOfTwoTabs = Configure<
    { timeout: 40_000 },
    Table<
      typeof saveInTwoTabs,
      [
        [args: ["both come back"], expected: AllSent],
        [args: ["A is closed, and a third tab opened"], expected: AllSent],
        [args: ["A is closed, and a third tab opened once B has sent its own"], expected: AllSent],
        [args: ["B comes back first"], expected: AllSent],
        [args: ["B is opened while A's wait"], expected: AllSent],
      ]
    >
  >;
  /**
   * And A never hears of its own requests, while B, which found its three saves on the
   * disk, lands the first. Then A hears of that, and both are closed. A program's
   * writes too, which nothing else has a copy of.
   */
  export type HearsLate = Table<
    typeof hearLate,
    [
      [args: ["saves", "at once"], expected: OthersWait],
      [args: ["saves", "later"], expected: OthersWait],
      [args: ["a program's writes", "at once"], expected: OthersWait],
      [args: ["a program's writes", "later"], expected: OthersWait],
    ]
  >;
  type OthersWait = { onDisk: ["2: as it was", "3: as it was"]; neverHad: []; lost: [] };
  type AllSent = { missing: []; lost: []; misnamed: []; waiting: [0, 0, 0, 0, 0, 0]; isChained: true };
}

declare namespace bytesWhileStoring {
  /** bytes read while they are still being stored are there, not "lost" -- a room asked for a just-queued version's text, and the write was dropped */
  export type ReadWhileStoring = Expect<Invoke<typeof readWhileStoring, []>, "=", { read: "x = 1\n" }>;
  /** a save another tab keeps as its difference from one this tab takes out can still be read, and says what it follows, on a visit after both */
  export type BehindAnotherTabs = Expect<
    Invoke<typeof letGoOfWhatAnotherTabNeeds, []>,
    "=",
    readonly ["TX-2", "start\n1\n2\n", "TX-1", undefined]
  >;
  /** also if it was made after the other was taken out: that one is there again, and is sent once more under its id */
  export type BehindOneThatIsGone = Expect<
    Invoke<typeof letGoOfWhatAnotherTabNeeds, [{ isGoneBefore: true }]>,
    "=",
    readonly ["TX-2", "start\n1\n2\n", "V-1", "TX-1"]
  >;
  /** what one tab does on hearing of a row that another took out changes nothing that is on the disk */
  export type HeardAfterAnother = Expect<
    Invoke<typeof hearAfterAnotherTab, []>,
    "=",
    [["TX-2", "start\n1\n2\n", "TX-1", undefined], ["TX-3", "start\n1\n2\n3\n", "TX-1", "TX-2"]]
  >;
  /** a row written as another tab deletes the bytes it names, with a row that named them or as garbage, has them */
  export type AsAnotherTabDeletes = Table<
    typeof writeAsAnotherTabDeletes,
    [
      [args: ["takes out a row"], expected: { text: "the same text in both tabs\n" }],
      [args: ["sweeps"], expected: { text: "the same text in both tabs\n" }],
    ]
  >;
}
