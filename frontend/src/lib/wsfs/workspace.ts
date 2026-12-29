/**
 * One workspace, open.
 *
 * Everything a consumer touches hangs off this: the tree renders the effective
 * view, the editor and the kernel read content through the same chain, and all
 * three therefore cannot disagree about what a file contains.
 *
 * `connect` is here: the state -- what the server has confirmed, the outbox,
 * and the view the two make -- and the sync loop that keeps it. The rest is
 * beside it, each lent that state by `connect`: `mutations.ts` (every way to
 * change a file: queued and sent, but for `undelete`, which the server is only
 * asked), `snapshots.ts` (what the workspace looked
 * like, and runs recorded against it), `rescue.ts` (the last write as a page
 * goes, and the notes it leaves) and `waiting.ts` (waiting, for so long, for
 * the server to answer or to know an entry). The types `connect` takes and
 * hands back are in `types.ts`, and exported from here as they always were.
 */
import { digestOf, inMemory } from "./bytes";
import * as changes from "./changes";
import * as confirmed from "./confirmed";
import { cache, type Content } from "./content";
import { changesNothing, ID_TAKEN, type Id, type Metadata, type Transaction, type WatchedState } from "./contract";
import * as effective from "./effective";
import { mergeHistory, type HistoryVersion } from "./history";
import { nothing, nowhere } from "./kept";
import { mint } from "./identity";
import { offset, readMintTime } from "./minted";
import * as loop from "./loop";
import { mutations } from "./mutations";
import * as outbox from "./outbox";
import * as paths from "./paths";
import { rescueAndRecovery } from "./rescue";
import { createRecorder, sayIfDropped } from "./snapshots";
import type { ChangeListener, DocumentListener, Options, Workspace } from "./types";
import { countQueue } from "./unsaved";
import { createAnswers, createArrivals } from "./waiting";
import { createWarmer } from "./warming";

export type {
  ChangeListener,
  Creation,
  Options,
  SnapshotBasis,
  Submission,
  Workspace,
} from "./types";

/**
 * Open a workspace: start syncing it with the server and hand back the
 * object everything else reads and writes through.
 *
 * Returns at once. The first Initialize is already on its way, replaying
 * whatever `restoredOutbox` held; `entries()` is empty until it answers. Call
 * `stop` when done with it.
 *
 * @example
 * const { database } = await startPersistence(id, onStorageChange);
 * const workspace = connect({
 *   workspace: id,
 *   transport: http(API_BASE + "/wsfs", authorizedHeaders),
 *   bytes: database.bytes,
 *   outboxStore: database.outboxStore,
 *   restoredOutbox: database.restoredOutbox,
 * });
 * workspace.watch(() => render(workspace.index()));
 */
export const connect = (options: Options): Workspace => {
  const { workspace, transport, keptUnder = workspace, user } = options;
  const bytes = options.bytes ?? inMemory();
  const store = options.outboxStore ?? nowhere;
  const restoredOutbox = options.restoredOutbox ?? nothing;
  const queue = outbox.queue(restoredOutbox.entries, store);
  const listeners = new Set<ChangeListener>();
  const documentListeners = new Set<DocumentListener>();
  const openFiles = new Set<(entry: Id) => string | undefined>();

  let map = confirmed.empty();
  let effectiveView = effective.of(map, []);
  let index = paths.index(effectiveView.view);

  const answers = createAnswers(store, restoredOutbox.answeredTransactions);
  const { answeredTransactions, awaitAnswer, giveUp } = answers;

  const content: Content = cache((entry, version) => readAt(entry, version));

  const recordAnswer: typeof answers.recordAnswer = (transaction, answer) => {
    if (answer.rejected && answer.reason === ID_TAKEN) {
      // The file may be at somebody else's version of that id, and what was sent from here isn't what that says.
      content.forget(transaction);
      map.forEach((entry) => entry.content_version === transaction && warmEntry(entry));
    }
    answers.recordAnswer(transaction, answer);
  };

  /**
   * An entry at the version a reader is shown: this client's own newest write,
   * from the moment it is made, and otherwise what the server last said.
   *
   * WHAT IS READ IS WHAT IS WRITTEN BACK. A program appending to a file, or a
   * person who closed one and opened it again, was given the text from before
   * their own waiting save, and what they made of it took that save out.
   */
  const asShown = (entry: Metadata): Metadata => {
    const { version, after } = queue.makingOn(entry.id, entry.content_version ?? null);
    return { ...entry, content_version: after ?? version };
  };
  const shown: Workspace["shown"] = (id) => {
    const entry = effectiveView.view.get(id);
    if (entry === undefined) return undefined;
    const at = asShown(entry);
    return { version: at.content_version ?? null, payload: content.peek(at) };
  };
  /** What nobody is shown any more is let go. */
  const letGoOfOthers = (entry: Metadata | undefined) => {
    if (entry !== undefined)
      content.keepOnly(entry.id, [entry.content_version ?? null, asShown(entry).content_version ?? null]);
  };

  /** Queued changes to files the server has yet to answer for, oldest first. */
  const unanswered = () =>
    queue
      .entries()
      .filter(({ request }) => !changesNothing(request) && !answeredTransactions.has(request.transaction));
  const stopCounting = countQueue(() => unanswered().length > 0);

  /**
   * The one door state leaves by. What is announced is the difference between
   * the view that was showing and the one now showing -- so a recomputation
   * that changes nothing a consumer can see announces nothing, whatever
   * prompted it.
   */
  const recompute = () => {
    const before = effectiveView;
    effectiveView = effective.of(map, queue.entries());
    index = paths.index(effectiveView.view);
    const what = changes.between(before, effectiveView);
    if (what.length === 0) return;
    listeners.forEach((listener) => listener(what));
  };

  /**
   * Content arrives before it is asked for, so the kernel's filesystem calls
   * are answered out of state rather than out of a request it must wait on.
   *
   * Through `createWarmer` rather than straight to `content.prefetch`, because
   * the two moments this is called from are both bursts: a stream replaying
   * everything a reconnect missed, and a snapshot naming every file in the
   * workspace. See `warming.ts` -- the entry is looked up again when the
   * request actually goes, so a file written twenty-five times during a
   * disconnect is fetched once, at the version it ended on.
   */
  const warmer = createWarmer({
    current: (id) => map.get(id),
    fetch: async (entry) => {
      await Promise.all([content.prefetch(entry), content.prefetch(asShown(entry))]);
    },
  });

  const warmEntry = (entry: Metadata | undefined) => warmer.request(entry);

  const { releaseArrived: arrivals, awaitArrival: knownToTheServer } = createArrivals((entry) => map.has(entry));

  const tellOfDocument = (write: Parameters<DocumentListener>[0]) => documentListeners.forEach((listener) => listener(write));

  const applyEvent = (event: import("./contract").StreamEvent) => {
    map = confirmed.applyEvent(map, event);
    // Somebody else's, under an id that waits here, is not what waits: that is still to be sent.
    const isOthers = user !== undefined && typeof event.user === "string" && event.user !== user;
    // One of this client's own, whose answer was lost on the way: this is it.
    if (!isOthers && queue.find(event.transaction) !== undefined) recordAnswer(event.transaction, { rejected: false });
    if (event.type === "write" || event.type === "create") tellOfDocument({ entry: event.id, version: event.transaction, document: event.document ?? undefined });
    if (!isOthers) {
      // It leaves the queue, and is never sent from here: one that another window sent has no other answer.
      flight.settle(event.transaction, { rejected: false });
      bytes.forget(queue.evict([event.transaction], { landed: true }));
    }
    letGoOfOthers(map.get(event.id));
    recompute();
    arrivals();
    warmEntry(map.get(event.id));
  };

  /**
   * Where each watched file stands, by name: the newest the stream said. Each
   * stream says them all as it opens, so after a reconnect this is current
   * again whatever was missed while it was down.
   */
  const watchedStates = new Map<string, WatchedState>();
  const watchedListeners = new Set<(state: WatchedState) => void>();
  const hearWatchedState = (state: WatchedState) => {
    watchedStates.set(state.name, state);
    watchedListeners.forEach((listener) => listener(state));
  };

  const entryAt = (path: paths.Path) => {
    const entry = index.at(path);
    if (entry === undefined) throw new Error(`No such entry: ${path}`);
    return entry;
  };

  const mutator = mutations({
    workspace,
    transport,
    options,
    queue,
    bytes,
    content,
    confirmedView: () => map,
    view: () => effectiveView.view,
    index: () => index,
    entryAt,
    recompute: recompute,
    answers: { ...answers, recordAnswer },
    knownToTheServer,
    nudge: () => sync.nudge(),
    warm: (entry) => warmEntry(map.get(entry)),
  });
  const { submit, unheard, flight } = mutator;

  const recorder = createRecorder({
    confirmedView: () => map,
    view: () => effectiveView.view,
    queue,
    shown,
    recordedTransactions: answeredTransactions,
    waitUntilHeard: awaitAnswer,
    submit,
    submitLeaving: (request) => transport.submit(workspace, request, { keepalive: true }),
  });

  /**
   * What an entry said at one version.
   *
   * The outbox first, because it holds versions the server has never heard
   * of. Asking the wire for one of those gets a 404, which is the right
   * answer to the wrong question: this client is the only place that write
   * exists, and it is right here.
   *
   * Safe for every caller. A room reconciling asks about versions it read off
   * the STREAM, and those are applied by definition -- they cannot be sitting
   * in this queue.
   */
  const readAt: Workspace["at"] = async (entry, version, kept) => {
    const queuedItem = kept ? undefined : queue.find(version);
    if (queuedItem?.content !== undefined) {
      const text = await outbox.textOf(queuedItem, queue, bytes);
      return { kind: "text", text };
    }
    return transport.content(workspace, entry, version, kept);
  };

  const rescuer = rescueAndRecovery({ workspace, keptUnder, transport, timing: options.timing });

  /**
   * What makes whatever is open here and not in the server's `entries` again. To
   * be done before anybody is shown those, so that nobody sees it go, and no tab
   * closes.
   */
  const createLostAgain = async (entries: ReadonlyMap<Id, Metadata>) => {
    const creates: (() => void)[] = [];
    for (const lost of map.values()) {
      if (entries.has(lost.id)) continue;
      const text = [...openFiles].map((textOf) => textOf(lost.id)).find((one) => one !== undefined);
      if (text === undefined) continue;
      const folder = entries.get(lost.parent ?? "");
      const parent = folder === undefined || folder.deleted === true ? null : folder.id;
      try {
        creates.push(await mutator.createAgain(lost, parent, text));
      } catch (reason) {
        console.warn(`${lost.name} could not be made again`, reason);
      }
    }
    return creates;
  };

  /**
   * One Initialize: gives the server what waits here, as much as fits in a
   * request, and takes its answers and what it says of every entry.
   */
  const initialize = async () => {
    /**
     * What cannot be read is dropped BEFORE the batch goes, not after.
     * Its bytes are gone, so it can never be sent however many times this
     * comes round -- and leaving it in place used to stop everything
     * behind it from being sent either.
     */
    const { requests: presented, unreadable, isRest } = await outbox.presentQueue(
      queue.entries(),
      queue,
      bytes,
    );
    if (unreadable.length > 0) {
      bytes.forget(
        queue.evict(unreadable.map(({ transaction }) => transaction)),
      );
      for (const { transaction, why } of unreadable) giveUp(transaction, new Error(why));
      options.onLoss?.(unreadable);
    }
    /**
     * WHAT THE SNAPSHOT SHOWS LEAVES THE QUEUE, presented or not. The
     * stream begins after the snapshot, so nothing else would ever take
     * it off, and the last of a file's saves left there is what every
     * later one is sent after, and refused for.
     *
     * Only the first of a file's saves is presented. Those behind it land
     * by themselves when the server is back before the stream is: they
     * were answered before this asks, or the snapshot stands at the last
     * of them.
     *
     * UNLESS ONE IN FRONT OF THAT HAS NO ANSWER: a tab that died left it, and
     * the one the snapshot shows is another tab's. Then all of them stay, and
     * are presented one after another until each has its answer.
     */
    const answeredBefore = queue
      .entries()
      .map(({ request }) => request.transaction)
      .filter((transaction) => answeredTransactions.has(transaction));
    const isWanted = () => !presented.some(({ transaction }) => mutator.isWithdrawn(transaction));
    const snapshot = await transport.initialize(workspace, presented, { isWanted });
    const ruledNow = new Set([...snapshot.applied_transactions, ...snapshot.rejected_transactions.map(({ transaction }) => transaction)]);
    const hasAnswer = (transaction: Transaction) => ruledNow.has(transaction) || answeredTransactions.has(transaction);
    let isAnyLeftInFront = false;
    const refused = new Set(snapshot.rejected_transactions.map(({ transaction }) => transaction));
    const shown = snapshot.entries.flatMap(({ id, content_version }) => {
      // Refused, though the file is at that id: somebody else's version has it.
      if (content_version && refused.has(content_version)) return [];
      const saves = queue.chain(id).map(({ request }) => request.transaction);
      const at = saves.findIndex((transaction) => transaction === content_version);
      if (saves.slice(0, Math.max(at, 0)).every(hasAnswer)) return saves.slice(0, at + 1);
      isAnyLeftInFront = true;
      return [];
    });
    const applied = new Set([...snapshot.applied_transactions, ...answeredBefore, ...shown]);
    /**
     * Replay is an answer like any other, and it used to be the one that
     * was not written down. A draft sent during Initialize left the queue
     * and was recorded nowhere, so a client that had reloaded called its
     * own landed work unsettled for ever -- which is exactly the question
     * a consumer asks before handing a snapshot to anybody else.
     */
    const ruled = [
      ...applied,
      ...snapshot.rejected_transactions.map(({ transaction }) => transaction),
    ];
    const beside = new Set(snapshot.beside_transactions);
    for (const transaction of applied) {
      const request = queue.find(transaction)?.request;
      const { draft = beside.has(transaction) } = (request ?? {}) as { draft?: boolean };
      const answer = { rejected: false, draft } as const;
      flight.settle(transaction, answer);
      recordAnswer(transaction, answer);
    }
    for (const { transaction, reason, version } of snapshot.rejected_transactions) recordAnswer(transaction, { rejected: true, reason, version });
    const entries = confirmed.snapshot(snapshot.entries);
    const createAll = await createLostAgain(entries);
    map = entries;
    createAll.forEach((create) => create());
    for (const { transaction, reason, version } of snapshot.rejected_transactions) {
      sayIfDropped(queue.find(transaction)?.request, reason);
      flight.settle(transaction, { rejected: true, reason, version });
    }
    bytes.forget(queue.evict(applied, { landed: true }));
    bytes.forget(queue.evict(ruled));
    map.forEach(letGoOfOthers);
    for (const { id, content_version: version, document } of snapshot.entries) if (version) tellOfDocument({ entry: id, version, document: document ?? undefined, isAnew: true });
    recompute();
    // The other door `map` changes by, so anybody waiting to hear that
    // their entry exists has to be let go here as well as in `applyEvent` --
    // a reconnect that arrives as a snapshot is otherwise a wait that only
    // its timeout ends.
    arrivals();
    snapshot.entries.forEach(warmEntry);
    // Asked again only when that took something off the queue, or it would never end.
    const hasMoved = presented.some(({ transaction }) => queue.find(transaction) === undefined);
    return { token: snapshot.token, isRest: (isRest || isAnyLeftInFront) && hasMoved };
  };

  const sync = loop.run(
    {
      reconcile: async () => {
        let answer = await initialize();
        while (answer.isRest) answer = await initialize();
        flight.resume();
        return answer.token;
      },
      follow: (token, alive, until) =>
        new Promise<void>((resolve) => {
          const finish = () => (subscription.close(), resolve());
          const subscription = transport.follow(workspace, token, {
            alive,
            event: applyEvent,
            onWatchedState: hearWatchedState,
            onFailure: finish,
          });
          until.addEventListener("abort", finish, { once: true });
        }),
    },
    options.timing,
  );

  return {
    id: workspace,
    keptUnder,
    entries: () => effectiveView.view,
    index: () => index,
    watch: (listener) => (
      listeners.add(listener),
      () => listeners.delete(listener)
    ),
    followWatchedFiles: (listener) => {
      watchedStates.forEach((state) => listener(state));
      watchedListeners.add(listener);
      return () => void watchedListeners.delete(listener);
    },

    /**
     * ASYNC, so a path not in the index yet REJECTS rather than throws. A
     * caller writing `read(path).then(...).catch(...)` -- a file opened the
     * moment its upload appeared in the tree -- would otherwise never see the
     * error, and never try again.
     */
    read: async (path) => content.read(asShown(entryAt(path))),
    readCached: (path) => content.peek(asShown(entryAt(path))),
    shown,
    showing: async (id) => {
      const entry = effectiveView.view.get(id);
      if (entry === undefined) throw new Error(`No such entry: ${id}`);
      const at = asShown(entry);
      const payload = await content.read(at);
      if (payload === undefined) throw new Error(`Not a file: ${entry.name}`);
      return { version: at.content_version ?? null, payload };
    },
    cachedAt: (id, version) => {
      const entry = effectiveView.view.get(id);
      return entry && content.peek({ ...entry, content_version: version });
    },
    warm: (id) => warmEntry(map.get(id)),
    /**
     * Straight to the transport, past the cache. The cache is keyed by the
     * token an entry is CURRENTLY at, which is exactly the version this is
     * never asked about -- and reconciling is rare enough that a read costs
     * less than a second cache keyed a second way.
     */
    at: readAt,

    history: async (entry, page = {}) => {
      /**
       * Queued work is only in front of the FIRST page. Later pages reach
       * further back than anything this client is still holding, so putting
       * the outbox in front of each would repeat it down the list.
       */
      const first = page.before === undefined;
      try {
        const serverPage = await transport.history(workspace, entry, page);
        return {
          versions: first
            ? mergeHistory(queue.entries(), entry, serverPage.versions)
            : serverPage.versions.map((one) => one as HistoryVersion),
          more: serverPage.more,
          hasServerAnswered: true,
        };
      } catch {
        /**
         * THE CASE THIS FEATURE IS MOST FOR. Somebody who cannot reach the
         * server is exactly the person asking where their work went, and the
         * answer is in the outbox -- which is here. Refusing to show it
         * because the other half is unreachable would withhold the only half
         * that was ever at risk.
         *
         * `hasServerAnswered` is false so a reader can say the list is partial rather than
         * letting it look like the whole history.
         */
        return {
          versions: first ? mergeHistory(queue.entries(), entry, []) : [],
          more: false,
          hasServerAnswered: false,
        };
      }
    },

    tutor: {
      ask: (query) =>
        transport.ask(workspace, {
          ...query,
          text: query.text,
          /** Minted here when a caller does not, so a retry is free. */
          message_id: query.message_id ?? mint(),
          offset: query.offset ?? offset(),
        }),
      hear: (token) => transport.hear(workspace, token),
      stop: (message) => transport.stopAnswer(workspace, message),
      submitToolAnswer: (token, call, answer) =>
        transport.submitToolAnswer(workspace, token, call, answer),
      submitCardChoice: (cardChoice) => transport.submitCardChoice(workspace, cardChoice),
      readSent: (message, read) => transport.readSent(workspace, message, read),
      readTool: (message, call) => transport.readTool(workspace, message, call),
      transcript: (page) => transport.conversation(workspace, page),
    },

    assets: {
      put: async (bytes, mime, purpose) => {
        const digest = await digestOf(bytes);
        await transport.storeAsset(workspace, digest, bytes, mime, purpose);
        return digest;
      },
      get: (digest) => transport.fetchAsset(workspace, digest),
    },

    /**
     * WAITS FOR THE ENTRY TO EXIST before asking for its document. A file is
     * opened the moment it is made, and may still be ahead of the server --
     * see `awaitArrival` in `waiting.ts`.
     */
    openDocument: async (entry) => {
      await knownToTheServer(entry);
      return transport.openDocument(workspace, entry);
    },
    readOpenFiles: (textOf) => (openFiles.add(textOf), () => void openFiles.delete(textOf)),
    followDocuments: (listener) => (documentListeners.add(listener), () => void documentListeners.delete(listener)),

    snapshot: recorder.snapshot,
    recordExecution: recorder.recordExecution,
    whenAnswered: recorder.whenAnswered,
    restore: mutator.restore,
    write: mutator.write,
    save: mutator.save,
    rescue: rescuer.rescue,
    rescueBeside: (entry, text, transaction) => {
      const version = effectiveView.view.get(entry)?.content_version;
      if (version != null) rescuer.rescueBeside(entry, version, text, transaction);
    },
    recover: rescuer.recover,

    keep: mutator.keep,
    create: mutator.create,
    folder: mutator.folder,
    move: mutator.move,
    remove: mutator.remove,
    undelete: mutator.undelete,
    outcome: mutator.outcome,
    withdraw: mutator.withdraw,
    unsettled: recorder.unsettled,
    unansweredSince: (entry) => {
      // Oldest first, so the first one unanswered is the answer.
      const waiting = unanswered().find(({ request }) => (request as { id?: string }).id === entry);
      const transaction = waiting?.request.transaction ?? unheard(entry);
      return transaction === undefined ? undefined : readMintTime(transaction)?.getTime();
    },

    /**
     * Warming stops with the workspace: its debouncer holds timers and page
     * listeners, and a stopped workspace warming content nobody will read is
     * a request made on behalf of something that no longer exists.
     */
    stop: () => (stopCounting(), rescuer.stop(), warmer.stop(), mutator.stop(), sync.stop()),
    nudge: sync.nudge,
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Configure, Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { appendTwice, badAfternoons, cutBetweenSaves, openWithMoreThanOneRequestCarries, reopenWithASaveWaiting, takeOverFromADeadTab, writeAfterASaveBeside, writeBesideAWaitingSave } from "./own-saves.harness";
import type {
  saveAfterAnOutage,
  savesTypedWhileAClassmateStored,
  saveTurnedAwayAtFirst,
  savesAnotherWindowSent,
  afterAReload,
  answerAWriteByReconnecting,
  atVersions,
  createEndToEnd,
  forwardCalls,
  historyOf,
  openFresh,
  readAcrossWrites,
  moveAndRefuse,
  replayOnReconnect,
  openAfterAReconnect,
  hearOfDocuments,
  openANewFile,
  openWithoutTheEntry,
  countRestarts,
  callTheTutor,
  hearWatchedFromTheStream,
  writeBytes,
} from "./workspace.harness";

/**
 * A person's own saves, each made on top of the last. Every save says what its
 * text was made from (`Made` in `outbox.ts`), and a reader is shown the newest.
 */
declare namespace connect.ownSaves {
  /** What a dead tab left behind is sent, also what lies before a save that another tab has sent already. */
  export type OfADeadTab = Expect<
    Invoke<typeof takeOverFromADeadTab, []>,
    "=",
    { kept: ["start\none\n", "start\none\ntwo\n", "start\nthree\n"]; file: "start\nthree\n" }
  >;
  /**
   * A FILE CLOSED WITH ITS SAVE WAITING AND OPENED AGAIN shows that save. It
   * showed the file from before it, and closing it again took the save's
   * lines out of the file, under a save that said it came after.
   */
  export type Reopened = Table<
    typeof reopenWithASaveWaiting,
    [
      [args: ["no connection"], expected: { shown: "title\nfirst\n"; file: "title\nfirst\nsecond\n" }],
      [args: ["saves turned away"], expected: { shown: "title\nfirst\n"; file: "title\nfirst\nsecond\n" }],
    ]
  >;

  /** A program reads back what it wrote, so that adding a line to a file twice adds two. */
  export type AppendTwice = Expect<
    Invoke<typeof appendTwice, []>,
    "=",
    { file: "run 1\nrun 2\n"; readBack: "run 1\nrun 2\n" }
  >;

  /** What a program made of the file from before a save that still waits is refused, and is never shown in place of that save. */
  export type BesideAWaitingSave = Expect<
    Invoke<typeof writeBesideAWaitingSave, []>,
    "=",
    {
      shown: "title\ntyped\n";
      told: "f was not saved: somebody else had changed it. What was written is in the file's History.";
      file: "title\ntyped\n";
      shownThen: "title\ntyped\n";
    }
  >;

  /**
   * What a program adds to a save that is kept beside the file was made from
   * that save, and so from the version it was typed on. Said to be made from the
   * classmate's, it would take their line out. It is refused, and kept.
   */
  export type AfterASaveBeside = Expect<
    Invoke<typeof writeAfterASaveBeside, []>,
    "=",
    { shown: "start\nmine\n"; file: "start\ntheirs\n"; beside: "start\nmine\n"; refused: ["start\nmine\nrun 1\n"] }
  >;

  /** The first of three lands before a reconnect or a reload: the other two go after it, and neither is refused. */
  export type CutBetween = Table<
    typeof cutBetweenSaves,
    [
      [args: ["the connection"], expected: { file: "1\n2\n3\n"; refused: 0 }],
      [args: ["the page"], expected: { file: "1\n2\n3\n"; refused: 0 }],
    ]
  >;

  /**
   * MORE THAN ONE REQUEST MAY CARRY goes in two. In one it was refused for
   * its size every time, and the workspace never opened again in that browser.
   */
  export type MoreThanOneRequestCarries = Configure<
    { timeout: 40_000 },
    Expect<
      Invoke<typeof openWithMoreThanOneRequestCarries, []>,
      "=",
      { files: ["a", "b", "c", "f"]; asked: 2; waiting: 0 }
    >
  >;

  /**
   * Whatever the order of saves, a classmate's, lost answers, cuts and
   * reloads: no version lacks a line of the one before it, every save is a
   * version or kept as one that was refused, and none is there twice.
   */
  export type BadAfternoons = Configure<{ timeout: 40_000 }, Expect<Invoke<typeof badAfternoons, []>, "=", []>>;
}

declare namespace connect {
  /** a fresh client reconciles, and sees the server's tree and its files */
  export type FreshClient = Expect<
    Invoke<typeof openFresh, []>,
    "=",
    { paths: ["lib", "main.py"]; read: true; contentReads: ["MAIN"] }
  >;

  /**
   * A create, end to end. The ids come back AT ONCE -- the change is
   * announced before the request has gone, and a caller that learned its id
   * from the answer would hear about its own work first. The new file shows,
   * and reads back, before anybody has answered: the cache remembers what
   * this client queued under the token it will be recorded against. And the
   * stream carrying it back changes nothing anybody can see -- the overlay
   * and the confirmation cancel -- so all that is said is that it landed.
   */
  export type Creation = Expect<
    Invoke<typeof createEndToEnd, []>,
    "=",
    {
      synchronous: true;
      paths: ["lib", "lib/new.py", "main.py"];
      appearances: 1;
      request: { op: "create"; name: "new.py"; parent: "LIB" };
      textReadBack: "hi";
      serverReads: 0;
      afterTheStream: ["acceptance"];
    }
  >;

  /**
   * Undo is not an operation here, it is a recomputation: a refused move
   * snaps back on its own, and the change that takes it back says so (only
   * the parent: the name never changed).
   */
  export type RefusedMove = Expect<
    Invoke<typeof moveAndRefuse, []>,
    "=",
    {
      during: ["lib", "lib/main.py"];
      after: ["lib", "main.py"];
      answer: true;
      retractions: ["reparent"];
    }
  >;
}

declare namespace connect.followWatchedFiles {
  /**
   * The stream's word on the watched files: each state to whoever listens,
   * the newest of each file at once to a listener that comes later, and
   * nothing after it stops. None of it is a change to the tree.
   */
  export type FromTheStream = Expect<
    Invoke<typeof hearWatchedFromTheStream, []>,
    "=",
    {
      early: ["settings.json@V-1", "settings.json@V-2", "course.json@V-7", "settings.json@V-3"];
      late: ["settings.json@V-2", "course.json@V-7"];
      changes: 0;
    }
  >;
}

declare namespace connect.content {
  /**
   * A file whose save the server turned away is unanswered from the moment
   * it was made, through every attempt, until one is answered -- and no
   * longer: the stream has not carried this one yet, and the caller, whose
   * own attempt failed, was never told. Another file's is not its business.
   */
  export type Unanswered = Expect<
    Invoke<typeof saveTurnedAwayAtFirst, []>,
    "=",
    { before: undefined; atOnce: "since it was made"; whileTurnedAway: "since it was made"; otherFile: undefined; onceAnswered: undefined; unsettled: [] }
  >;

  /**
   * A save this page never sent, because another window of the workspace
   * did, is answered by the stream that carries it. Nothing else will say so,
   * and the file would be unsaved here for as long as the page is open.
   */
  export type AnsweredByTheStream = Expect<
    Invoke<typeof savesAnotherWindowSent, []>,
    "=",
    { before: true; after: undefined; answer: { rejected: false } }
  >;

  /**
   * Content across writes. From the moment this client writes, the file reads
   * as it was written. Once the stream carries it, nobody is asked: the cache
   * remembered it under the transaction it would be recorded as. Somebody
   * else's write is a token nobody here holds, and is asked for.
   */
  export type AcrossWrites = Expect<
    Invoke<typeof readAcrossWrites, []>,
    "=",
    {
      whileQueued: "new text";
      onceOwnConfirmed: "new text";
      readsForOwn: 0;
      afterTheirs: "their text";
    }
  >;

  /**
   * `at` asks the outbox first: a version only this client holds would be a
   * truthful 404 from the server, and the text is right here. Anything else
   * goes to the server.
   */
  export type At = Expect<
    Invoke<typeof atVersions, []>,
    "=",
    {
      queuedPayload: { kind: "text"; text: "only here" };
      readsForQueued: 0;
      older: { kind: "text"; text: "older" };
    }
  >;

  /**
   * A write names bytes by hash, so the bytes are stored first, under the
   * hash the write then names.
   */
  export type Bytes = Expect<
    Invoke<typeof writeBytes, []>,
    "=",
    {
      order: ["submit after 1 stored"];
      storeCall: { mime: "application/octet-stream" };
      content: { type: "binary"; hash: true; size: 2; mime: "application/octet-stream" };
    }
  >;
}

declare namespace connect.history {
  /**
   * Queued work is in front of the FIRST page, and only that one -- a later
   * page reaches further back than anything still queued. Offline, the
   * queued half is still shown, because somebody who cannot reach the server
   * is exactly the person asking where their work went; `hasServerAnswered` is false so
   * the list does not pass for the whole history.
   */
  export type MergedHistory = [
    Expect<
      Invoke<typeof historyOf, [scenario: "first"]>,
      "=",
      {
        versions: [{ transaction: "the write"; standing: "queued" }, { transaction: "V-1"; standing: "applied" }];
        more: true;
        hasServerAnswered: true;
      }
    >,
    Expect<
      Invoke<typeof historyOf, [scenario: "offline"]>,
      "=",
      { versions: [{ transaction: "the write"; standing: "queued" }]; more: false; hasServerAnswered: false }
    >,
    Expect<
      Invoke<typeof historyOf, [scenario: "later"]>,
      "=",
      { versions: [{ transaction: "V-0"; standing: "applied" }]; more: false; hasServerAnswered: true }
    >,
  ];
}

declare namespace connect.reconnect {
  /**
   * A write made offline is still written down when its request fails, and
   * the caller hears why. When the connection is back, Initialize is shown
   * it with its text filled back in from the byte store; its answer takes it
   * off the outbox and is recorded; and the pump does NOT send it again --
   * the same work twice is the duplication everything here exists to avoid.
   */
  export type Replay = Expect<
    Invoke<typeof replayOnReconnect, []>,
    "=",
    {
      caller: "offline";
      outboxWhileOffline: [true];
      replay: [{ id: "MAIN"; against: "V-1"; text: "typed offline"; draft: false; origin: "write"; mine: true }];
      outboxAfterwards: 0;
      isRecorded: true;
      pumpRequests: 0;
    }
  >;

  /** A write the reconnect answered for, before it was ever sent, is answered to whoever waits for it. */
  export type AnsweredByReconnecting = Expect<
    Invoke<typeof answerAWriteByReconnecting, []>,
    "=",
    { answer: { rejected: false; draft: false }; sentBesides: 0 }
  >;

  /**
   * Saves that landed while no stream was open leave the queue by the
   * snapshot that shows them: only the first of a file's is presented, and no
   * event will say so of the others. Left there, the last of them is what
   * every later save is sent after, and each is refused, a reload included.
   */
  export type LandedBeforeIt = Expect<
    Invoke<typeof saveAfterAnOutage, ["before"]>,
    "=",
    { presented: 1; answers: ["stored", "stored"] }
  >;
  export type LandedDuringIt = Expect<
    Invoke<typeof saveAfterAnOutage, ["during"]>,
    "=",
    { presented: 1; answers: ["stored", "stored"] }
  >;
  /** With another person's save on top, the snapshot can't show it. The next save is made on theirs, and follows it. */
  export type LandedUnderAnother = Expect<
    Invoke<typeof saveAfterAnOutage, ["during, and somebody else's"]>,
    "=",
    { presented: 1; answers: ["stored", "stored"] }
  >;

  /**
   * None of the saves typed with no connection is taken over what a classmate
   * stored meanwhile, not only the first of them. They are in the file's
   * history, and the room, which has both, stores what it says.
   */
  export type TypedWhileAClassmateStored = Expect<
    Invoke<typeof savesTypedWhileAClassmateStored, []>,
    "=",
    { file: "a classmate's lines"; taken: 0 }
  >;

  /**
   * The outbox a previous page load left is presented to the first
   * Initialize. A row whose bytes are gone can never be sent, so it is said
   * out loud through `onLoss` and dropped BEFORE the batch goes rather than
   * stopping everything behind it.
   */
  export type AfterAReload = Expect<
    Invoke<typeof afterAReload, []>,
    "=",
    {
      presentation: [{ transaction: "TX-KEPT"; id: "MAIN"; against: "V-1"; text: "typed before the reload"; draft: false; origin: undefined }];
      lostTransactions: ["TX-LOST"];
      pumpRequests: 0;
    }
  >;

  /**
   * A token the server never issued means this client's state is unsound,
   * and it starts over at Initialize -- by either route a request takes. An
   * ordinary refusal is a conflict, not a reason to.
   */
  export type Unsound = [
    Expect<
      Invoke<typeof countRestarts, [reason: "the version presented was never issued", via: "move"]>,
      "=",
      { reconciliations: 1 }
    >,
    Expect<Invoke<typeof countRestarts, [reason: "stale", via: "move"]>, "=", { reconciliations: 0 }>,
    Expect<
      Invoke<typeof countRestarts, [reason: "the version presented was never issued", via: "write"]>,
      "=",
      { reconciliations: 1 }
    >,
  ];
}

declare namespace connect.openDocument {
  /**
   * WAITS FOR THE ENTRY TO EXIST. A file made a moment ago may still be
   * ahead of the server, and asking for its document then gets a truthful
   * 404. The wait ends on the stream event that confirms
   * the create -- which the change feed does not announce, because it
   * changes nothing anybody can see.
   */
  export type WaitsForTheEntry = Expect<
    Invoke<typeof openANewFile, []>,
    "=",
    { beforeTheStream: 0; answer: "V-DOC"; asked: [["WS-1", true]] }
  >;

  /** a reconnect that arrives as a snapshot is the other door, and lets the wait go too */
  export type OrTheSnapshot = Expect<
    Invoke<typeof openAfterAReconnect, []>,
    "=",
    { beforeTheSnapshot: 0; answer: "V-DOC" }
  >;

  /**
   * IT GIVES UP AND GOES ANYWAY. A refused create is never confirmed, and a
   * file hanging in "opening" for ever is worse than a 404.
   */
  export type GivesUp = Expect<
    Invoke<typeof openWithoutTheEntry, []>,
    "=",
    { justBefore: 0; atThirtySeconds: 1; answer: "V-DOC" }
  >;

  /**
   * Each write is told of with the file's document, if it has one, before
   * anybody hears that the file was written. What was missed while the
   * connection was away is told of once it is back: every file, as it is then.
   */
  export type Told = Expect<
    Invoke<typeof hearOfDocuments, []>,
    "=",
    {
      onTheStream: ["MAIN TX-1 in D-1", "MAIN TX-2 in none"];
      toldBefore: true;
      afterAReconnect: ["MAIN TX-3 in D-2"];
      afterStopping: [];
    }
  >;
}

declare namespace connect.passThrough {
  /** an asset is named by its sha256, which `put` returns */
  export type Assets = Expect<
    Invoke<typeof forwardCalls, []>,
    "=",
    {
      digest: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
      blob: true;
      calls: [
        [
          "storeAsset",
          "WS-1",
          "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
          [97, 98, 99],
          "image/png",
          "whiteboard",
        ],
        ["fetchAsset", "WS-1", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
      ];
    }
  >;

  /**
   * A question's id is minted here when the caller sends none -- a fresh one
   * each time, so a retry that sends the same one is the caller's choice --
   * and the clock's offset filled in. Whatever the caller did send is kept.
   */
  export type Tutor = Expect<
    Invoke<typeof callTheTutor, []>,
    "=",
    {
      mintedIds: ["string", true];
      offsets: ["filled", 61];
      givenId: "M-1";
      rest: [
        ["hear", "WS-1", "K"],
        ["stopAnswer", "WS-1", "M-1"],
        ["submitToolAnswer", "WS-1", "K", "C-1", { ok: true }],
        ["submitCardChoice", "WS-1", { message_id: "M-1"; call: "C-1"; choice: "dismissed" }],
        ["readSent", "WS-1", "M-1", { entry: "E-1"; picture: true }],
        ["readTool", "WS-1", "M-1", "C-1"],
        ["conversation", "WS-1", { limit: 5 }],
      ];
    }
  >;
}
