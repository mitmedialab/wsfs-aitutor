/**
 * One workspace, open.
 *
 * Everything a consumer touches hangs off this: the tree renders the effective
 * view, the editor and the kernel read content through the same chain, and all
 * three therefore cannot disagree about what a file contains.
 */
import { digestOf, inMemory, type Store } from "./bytes";
import * as changes from "./changes";
import * as confirmed from "./confirmed";
import { cache, type Content, type Payload } from "./content";
import {
  settledHere,
  UNSOUND,
  type Answering,
  type ToolAnswer,
  type Asked,
  type Asking,
  type Body,
  type Id,
  type Metadata,
  type Response,
  type Submitted,
  type Transaction,
  type Transcript,
  type Version,
  type Write,
} from "./contract";
import * as effective from "./effective";
import { merged, type Told } from "./history";
import { nothing, nowhere, type Kept, type Restored } from "./kept";
import { mint } from "./identity";
import { offset } from "./minted";
import * as loop from "./loop";
import * as outbox from "./outbox";
import { forget, stash, stashed, STALE_MS } from "./stash";
import * as paths from "./paths";
import { warming } from "./warming";
import * as writes from "./writes";
import { heldAs } from "./writes";
import type { Transport } from "./transport";

/** What {@link connect} needs to open one workspace. */
export type Options = {
  /** The workspace to open. */
  workspace: Id;
  /** How to reach the server; `http` for a real one. */
  transport: Transport;
  /**
   * Where queued payloads are kept, by digest. In memory if left out; pass
   * the store `startPersistence` hands back to keep them across reloads.
   */
  bytes?: Store;
  /**
   * How the sync loop backs off and how long its watchdog waits for traffic.
   * Defaults to `loop.DEFAULTS`, exported as `timing`.
   */
  timing?: loop.Timing;
  /**
   * Whether a shared document here speaks for this entry.
   *
   * Answering yes closes `write` for it. Content that came out of an editor
   * moves as a CRDT update and reaches the file through the document that
   * holds it, because typing text in creates NEW characters and the same work
   * arriving twice survives twice. That is rule one, and until now it was a
   * convention -- nothing stopped a second route being added years later by
   * somebody who had not read this.
   *
   * No CRDT is named here. A consumer holding documents is the only party
   * that knows which entries have one.
   */
  shared?: (entry: Id) => boolean;
  /**
   * Where the queue is written down, and what it held when this client last
   * ran. Say nothing and the outbox lives and dies with the page, which loses
   * work and is the default only because a consumer must choose its storage.
   */
  kept?: Kept;
  restored?: Restored;
  /**
   * Queued work that can never be sent, because the bytes it named are gone.
   *
   * Reported rather than swallowed: it is the one loss this client cannot
   * undo, and a user who is told can retype a paragraph. One that is not told
   * finds out much later, from a file that is missing something.
   */
  lost?: (entries: outbox.Unreadable[]) => void;
  /**
   * How long a snapshot waits for the writes it names to be answered before
   * naming what the server has confirmed instead. See `snapshot`.
   */
  snapshotWaits?: number;
};

/**
 * What a snapshot names for each entry, beyond what the server has confirmed.
 */
export type Showing = {
  /**
   * Per entry, a write the caller has just sent for it -- applied, kept as a
   * draft, or refused, the server can rebuild any of them. For text that left
   * the editor this instant, which may not have reached the outbox yet.
   */
  stored?: ReadonlyMap<Id, Transaction>;
  /**
   * Name exactly what the server has confirmed, and wait for nothing: what a
   * snapshot was before it named this client's own writes. The fallback for a
   * snapshot that was refused anyway -- a server older than this client, say.
   */
  confirmedOnly?: boolean;
};

/** How long a snapshot waits for the writes it names. See `snapshot`. */
const SNAPSHOT_WAITS = 15_000;

/**
 * A listener is handed what changed. Consumers that only need to know THAT
 * something did can keep ignoring the argument.
 */
export type Changed = changes.Watching;

/**
 * A submitted transaction: its id, available before anything is announced,
 * and the server's answer, available much later.
 *
 * The id has to come back synchronously. Queueing the request recomputes the
 * view and announces the change it makes, and that happens before the request
 * is even sent -- so a caller that only learned its transaction id when the
 * promise resolved would learn it after being told about its own work.
 *
 * `settled` does not reject on a refusal: a refused transaction is taken back
 * by the same recomputation that showed it, and the reason is in the response
 * for a caller that wants to say something about it.
 */
export type Submitting = {
  transaction: Transaction;
  settled: Promise<Response>;
};

/** A create also names the entry it is bringing into existence. */
export type Creating = Submitting & { entry: Id };

/**
 * Whether the entry's room already holds the text being written.
 *
 * True only from the room itself. The server then moves the room's standing
 * with the write, so nothing settling in between carries the text back in.
 * A panel storing text the room has not got yet leaves it false.
 */
export type Sharing = { inRoom?: boolean };

/**
 * One workspace, open: its tree, its files, and every way to change them.
 *
 * Reads answer out of the EFFECTIVE view: what the server has confirmed,
 * with this client's queued work laid over it. So a file shows, moves or
 * disappears the moment it is asked to, and snaps back by itself if the
 * server refuses.
 *
 * Every mutation is queued in the outbox and sent from there, and returns a
 * {@link Submitting}: the transaction id at once, the server's answer later.
 * Made by {@link connect}.
 */
export type Workspace = {
  /**
   * Which workspace this is.
   *
   * Every scoped endpoint needs it, and a consumer holding only this object
   * would otherwise have to be handed the id separately and keep the two in
   * step -- which is exactly how a client goes on calling routes for the
   * wrong workspace, or for none.
   */
  id: Id;
  /**
   * Every entry by id, as this client shows it: confirmed, with queued work
   * laid over. Includes deleted entries (`deleted: true`), which keep their
   * rows; `index` holds only what is reachable.
   */
  entries: () => effective.View;
  /** Paths over `entries`: only entries whose every ancestor is live. */
  index: () => paths.Index;
  /**
   * Be told when the view changes. Called with what changed, once per
   * recomputation that changed something visible. Returns the unsubscribe.
   */
  watch: (changed: Changed) => () => void;

  /**
   * What the file at `path` holds now, from the cache or the server.
   *
   * Undefined for a folder. Throws if nothing is at `path`. Content from a
   * queued write is read back before the server has heard of it.
   */
  read: (path: paths.Path) => Promise<Payload | undefined>;
  /**
   * What `read` would answer, if it is already in hand: no network, no
   * waiting. Undefined when it would have to fetch. Throws if nothing is at
   * `path`.
   */
  holding: (path: paths.Path) => Payload | undefined;
  /**
   * What one file held at one version.
   *
   * `read` answers for a file as it stands, which is what almost everything
   * wants. This answers for a version by name, which is what a consumer
   * RECONCILING needs -- and it needs two of them at once, both older than
   * anything it is showing. A shared document catching up with a write that
   * did not go through it applies the difference between two SERVER versions,
   * because diffing from the document instead would describe the user's own
   * unsent work as text to delete. See `rooms.ts`.
   *
   * By entry rather than by path: the caller is holding a room open on an id,
   * and the file may have been renamed since the version it is asking about.
   */
  at: (entry: Id, version: Version) => Promise<Payload>;
  /**
   * What this file has said, newest first: queued work, then what the server
   * holds -- everything it accepted, and this user's own drafts and refusals.
   *
   * The queued half is the reason this is not just a call: a client with no
   * network still has a history, and it is the half nobody else can rebuild.
   */
  history: (
    entry: Id,
    asking?: { before?: string; limit?: number },
  ) => Promise<{ versions: Told[]; more: boolean; told: boolean }>;
  /**
   * Put back what this file said at that version.
   *
   * A NEW WRITE, not a rewind. It presents the token that is current now, so
   * it is refused if somebody moved the file on -- which is right, because
   * restoring over work you have not seen is how a restore loses more than it
   * recovers. The version restored from is still in the history afterwards.
   */
  restore: (entry: Id, version: Version) => Promise<Submitting>;
  /**
   * Bytes the workspace keeps without them being a file in it -- pictures on
   * a whiteboard, figures the tutor drew. Named by their sha256, which `put`
   * returns. See `Transport.storeAsset`.
   */
  assets: {
    /** Upload, and resolve to the digest to name them by. */
    put: (bytes: Uint8Array, mime: string, purpose: string) => Promise<string>;
    /** Bytes put earlier, by digest. */
    get: (digest: string) => Promise<Blob>;
  };
  /**
   * This file's collaboration room, as this host serves it.
   *
   * Here rather than reached for directly, because these calls are scoped by
   * workspace and authorised like every other -- and a caller holding this
   * object already has both.
   */
  room: {
    /**
     * Make the room exist and fill it, and resolve to the version of the file
     * it holds (null for a file no room can hold). Waits first, up to 30s,
     * for the server to have heard of an entry created here.
     */
    settle: (entry: Id) => Promise<Version | null>;
    /** Have the server fill the room in the background. See `Transport.warmRoom`. */
    warm: (entry: Id) => Promise<void>;
    /** This room's member just wrote the file at `version`. See `Transport.roomStored`. */
    stored: (entry: Id, version: Version) => Promise<void>;
    /** Put this client's own update into the room through the server. See `Transport.handOver`. */
    handOver: (entry: Id, update: Uint8Array) => Promise<void>;
  };
  /**
   * The tutor: ask it something, hear the answer, read back what was said.
   *
   * Grouped like `room` and for the same reason -- these are scoped by
   * workspace and authorised like everything else, and a caller holding this
   * object already has both.
   */
  tutor: {
    /**
     * `system`, if sent, is standing instructions for this question -- said
     * after the tutor's own system prompt and before any of the conversation.
     * Per-question and never written down, so a caller that wants it on the
     * next question sends it again. See `Asking.system` on the server.
     *
     * `model`, if sent, is which model answers this one, by the name its
     * provider gives it -- and it must be one the server offers, which is a
     * short list rather than anything a provider has. Omitted or null means
     * the server's default, which is what every caller sent before this
     * existed. Unlike `system` it IS written down, so a transcript says what
     * answered each turn. See `Asking.model` on the server.
     *
     * `thinking`, if sent, is how hard that model should think -- and it must
     * be one of the levels THAT model offers, which is a different set for
     * each of them. A caller learns which from whatever handed it the model
     * in the first place -- for this host, the workspace load; see
     * `endpoints.py`. Omitted means the model's own default, which is the
     * fastest it has, so a caller that never heard of levels asks exactly
     * what it always asked.
     */
    ask: (asking: Omit<Asking, "message"> & { message?: Id }) => Promise<Asked>;
    /** The answer `ask` started, delta by delta; ends after the `ended` delta. */
    hear: (token: string) => AsyncIterable<Answering>;
    /** Report on a tool the tutor asked this page to use. */
    toolAnswered: (token: string, call: string, answer: ToolAnswer) => Promise<void>;
    /** This person's conversation in this workspace, newest first, a page at a time. */
    said: (asking: { before?: string; limit?: number }) => Promise<Transcript>;
  };
  /**
   * Record that the workspace looked like this.
   *
   * A transaction, so it goes through the outbox and survives being offline
   * -- which is the whole reason it is one. It changes nothing, presents no
   * token and cannot conflict; what it can be refused for is naming a version
   * the server never heard of.
   *
   * WHAT IS ON SCREEN, NOT WHAT IS CONFIRMED. A snapshot says which code a run
   * executed, or which code the tutor is shown for a question, and both are
   * the text in front of the user. Each entry's content is therefore named as
   * the newest write this client has made for it -- `stored`, else the newest
   * one still in the outbox -- and only failing those as the confirmed
   * version. Naming the confirmed version linked runs to the code before the
   * last few seconds of typing, and showed the tutor code the student had
   * already changed: a write in flight or queued is not dirty any more, but
   * the server has not confirmed it either.
   *
   * IT WAITS FOR THOSE WRITES to be answered, however the server rules,
   * because writes to a file go out one at a time on their own and a snapshot
   * overtaking one would name a version that does not exist yet. A refused
   * write or a draft is still named: the server keeps both and rebuilds both.
   * The wait is bounded (`Options.snapshotWaits`); a write still unanswered by
   * then is named as the confirmed version, and an entry the server has not
   * heard of at all is left out -- a snapshot that goes late and approximate
   * is worth more than one that never goes.
   */
  snapshot: (entries: Id[], showing?: Showing) => Submitting;
  /**
   * Record what running a file produced, against a snapshot.
   *
   * Output is only evidence if you can say what it was evidence ABOUT, which
   * is what the snapshot is for.
   */
  executed: (
    entry: Id,
    snapshot: Transaction,
    outputs: unknown[],
    ok: boolean,
  ) => Submitting;
  /**
   * Make the file at `path` say this. Shows at once; sent after any write to
   * the same file still in front of it.
   *
   * A path nobody holds is a create (see `create`), under the parent the path
   * names. Throws, without queueing anything, if a shared document speaks
   * for the file (`Options.shared`): text reaches that file through its
   * document, or through `shares`.
   */
  write: (
    path: paths.Path,
    content: string | Uint8Array,
    mime?: string,
  ) => Submitting;
  /**
   * Record this without making it the file's content.
   *
   * For a client whose text has reached nobody else. The token it presents is
   * not consumed and nothing rebases under it, so the write that eventually
   * shares the work presents the same one.
   *
   * BY ENTRY, NOT BY PATH, and that is the case it exists for: a file being
   * deleted underneath somebody is exactly when their unstored work needs
   * keeping, and by then it has no path to name.
   */
  keep: (
    entry: Id,
    content: string | Uint8Array,
    mime?: string,
  ) => Submitting;
  /**
   * The write a shared document makes for the file it speaks for.
   *
   * The same write `write` makes, minus the refusal -- this is the route rule
   * one leaves open, and it takes an ENTRY because the document holds an id
   * and the file may have been renamed under it since.
   */
  shares: (
    entry: Id,
    content: string | Uint8Array,
    mime?: string,
    options?: Sharing,
  ) => Submitting;
  /**
   * THE LAST ATTEMPT, made as the page goes away.
   *
   * Every other write here is careful: it hashes the payload, puts the bytes
   * in the durable outbox, records the transaction, and only then goes to the
   * server -- so that a request lost to a flat battery or a closed lid is
   * still on the machine when the person comes back. Each of those steps is
   * an `await`, and that is exactly what makes them useless in the one moment
   * this is for. A document being torn down does not run the continuation
   * after an IndexedDB round trip, and the fetch at the end of it is
   * cancelled with the document even if it does.
   *
   * So this skips all of it. No hashing, no outbox, no bookkeeping: one
   * `keepalive` POST, made before anything can yield, which is the only kind
   * of request the browser promises to finish after the page is gone.
   *
   * WHAT IT GIVES UP. It is unacknowledged -- nothing here will ever learn
   * whether it landed -- and it is not retried, because there is no longer
   * anywhere to retry from. It can also lose to the 64KB the browser allows
   * all keepalive bodies together. It is a strictly better last resort than
   * an ordinary write, not a replacement for one: `store` remains what a
   * panel closing and an idle keyboard both use, and this runs after it.
   *
   * A duplicate is harmless. The transaction is minted fresh and the server
   * adjudicates writes against the version they claim to follow, so the worst
   * case is a second version holding the text the first one already had.
   */
  rescue: (entry: Id, text: string) => void;

  /**
   * Act on the notes the last session left behind. See `stash.ts`.
   *
   * Called once the first snapshot is in, because every question it asks is
   * about what the server currently holds. Answers what it did, so a caller
   * can say so.
   */
  recovered: () => Promise<Recovery>;

  /**
   * These drafts' work has since reached everybody else.
   *
   * Told to the server rather than remembered here: the case worth reporting
   * is a machine that never came back, and a note kept only on that machine
   * goes with it.
   */
  cleared: (transactions: Transaction[]) => Promise<void>;
  /**
   * Make a new file at `path`, under the folder the path names. It shows at
   * once, with a freshly minted id in `entry`; a write to it on the very next
   * line is sent after the create. Throws if the parent folder does not
   * exist.
   */
  create: (
    path: paths.Path,
    content: string | Uint8Array,
    mime?: string,
  ) => Creating;
  /** Make a new, empty folder at `path`. Shows at once, like `create`. */
  folder: (path: paths.Path) => Creating;
  /**
   * Rename and/or reparent the entry at `from` so it is at `to`. Refused by
   * the server if somebody else moved it first. Throws if nothing is at
   * `from`, or if the folder `to` names does not exist.
   */
  move: (from: paths.Path, to: paths.Path) => Submitting;
  /**
   * Delete the entry at `path`. A folder is tombstoned alone: its contents
   * keep their rows and lose their paths. Refused by the server if the entry
   * changed since this client last saw it. Throws if nothing is at `path`.
   */
  remove: (path: paths.Path) => Submitting;

  /**
   * Which of these transactions this client has not yet heard the server
   * confirm -- queued, in flight, or answered but not yet carried by the
   * stream.
   *
   * A snapshot names transactions, and a client shows its own work the
   * instant it makes it, so a snapshot can name work that has never left this
   * machine. Nothing anywhere else can rebuild that: the bytes are here and
   * nowhere. A consumer handing a snapshot to something that will read it
   * elsewhere asks this first, and an empty answer is what makes the snapshot
   * portable.
   */
  unsettled: (transactions: Iterable<Transaction>) => Transaction[];

  /**
   * Close the stream and stop syncing, sending and warming. Queued work stays
   * queued (and kept, if the outbox is durable) for the next `connect`.
   */
  stop: () => void;
  /**
   * Go back through Initialize now: drop the stream if one is open, and skip
   * any backoff. For a tab that has just become visible or come online.
   */
  nudge: () => void;
};

const TEXT = "text/plain";

const isText = (content: string | Uint8Array): content is string =>
  typeof content === "string";

/**
 * What a kernel produced, reduced to what can actually be stored.
 *
 * A queued transaction is WRITTEN DOWN, and IndexedDB stores it by structured
 * clone -- which refuses a class instance, a proxy, a function. Kernel output
 * is full of those, and the failure is not local: the clone throws, the whole
 * durable write fails, and the client reports that the outbox has stopped
 * reaching disk. One unstorable output turns into "your work is not being
 * saved".
 *
 * JSON is the right filter rather than a lucky one: the server stores these
 * as JSONB, so anything that does not survive the round trip was never going
 * to be kept anyway. Doing it HERE means the queue only ever holds what the
 * wire and the disk can both take.
 */
const plainly = (outputs: unknown[]): unknown[] => {
  try {
    return JSON.parse(JSON.stringify(outputs)) as unknown[];
  } catch {
    /** Circular, or holding a BigInt. Better to keep the run than the shape. */
    return outputs.map((one) => ({
      unstorable: Object.prototype.toString.call(one),
    }));
  }
};

/**
 * What became of the notes a previous session left. See `Workspace.recovered`.
 *
 * `replayed` is text that has been put back into the outbox and will arrive;
 * `landed` was already on the server, so the note was only ever a spare copy;
 * `contested` is the one worth telling somebody about -- the entry moved on
 * without this text, so putting it back would take somebody else's work away,
 * and it has been left where it is instead.
 */
export type Recovery = {
  replayed: Id[];
  landed: Id[];
  contested: { entry: Id; text: string }[];
};

/**
 * Open a workspace: start syncing it with the server and hand back the
 * object everything else reads and writes through.
 *
 * Returns at once. The first Initialize is already on its way, replaying
 * whatever `restored` held; `entries()` is empty until it answers. Call
 * `stop` when done with it.
 *
 * @example
 * const { database } = await startPersistence(id, onStorageChange);
 * const workspace = connect({
 *   workspace: id,
 *   transport: http(API_BASE + "/wsfs", authorizedHeaders),
 *   bytes: database.bytes,
 *   kept: database.kept,
 *   restored: database.restored,
 * });
 * workspace.watch(() => render(workspace.index()));
 */
export const connect = (options: Options): Workspace => {
  const { workspace, transport } = options;
  const bytes = options.bytes ?? inMemory();
  const kept = options.kept ?? nowhere;
  const restored = options.restored ?? nothing;
  const queue = outbox.queue(restored.entries, kept);
  const listeners = new Set<Changed>();

  let map = confirmed.empty();
  let shown = effective.of(map, []);
  let index = paths.index(shown.view);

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
  const recorded = new Set<Transaction>(restored.recorded);

  /** Everybody waiting for the server to answer one of this client's own. */
  const awaitingAnswer = new Map<Transaction, Set<() => void>>();

  const answered = (transaction: Transaction) => {
    recorded.add(transaction);
    kept.answered([transaction]);
    const waiting = awaitingAnswer.get(transaction);
    awaitingAnswer.delete(transaction);
    waiting?.forEach((heard) => heard());
  };

  /**
   * Settles once the server has answered `transaction`, however it ruled --
   * or once `within` has passed. Resolves to which of the two it was.
   */
  const heard = (transaction: Transaction, within: number): Promise<boolean> =>
    new Promise<boolean>((settled) => {
      if (recorded.has(transaction)) return settled(true);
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

  const content: Content = cache((entry, version) =>
    transport.content(workspace, entry, version),
  );

  /**
   * The one door state leaves by. What is announced is the difference between
   * the view that was showing and the one now showing -- so a recomputation
   * that changes nothing a consumer can see announces nothing, whatever
   * prompted it.
   */
  const recomputed = () => {
    const before = shown;
    shown = effective.of(map, queue.entries());
    index = paths.index(shown.view);
    const what = changes.between(before, shown);
    if (what.length === 0) return;
    listeners.forEach((changed) => changed(what));
  };

  /**
   * Content arrives before it is asked for, so the kernel's filesystem calls
   * are answered out of state rather than out of a request it must wait on.
   *
   * Through `warming` rather than straight to `content.prefetch`, because
   * the two moments this is called from are both bursts: a stream replaying
   * everything a reconnect missed, and a snapshot naming every file in the
   * workspace. See `warming.ts` -- the entry is looked up again when the
   * request actually goes, so a file written twenty-five times during a
   * disconnect is fetched once, at the version it ended on.
   */
  const warm = warming({
    current: (id) => map.get(id),
    fetch: (entry) => content.prefetch(entry),
  });

  const readied = (entry: Metadata | undefined) => warm.wanted(entry);

  /**
   * Everybody waiting for the server to have heard of an entry at all.
   *
   * WHY NOT `listeners`. The obvious place to wait is the change feed, and it
   * is the wrong one: `recomputed` announces the difference between the view
   * that was showing and the one now showing, and a create being CONFIRMED
   * usually changes neither -- the entry has been in the view optimistically
   * since the moment it was minted. So the one event this needs to hear is
   * precisely the one the feed is designed not to mention. Hung off `applied`
   * instead, which runs for every stream event whether or not it moved
   * anything a consumer can see.
   */
  const awaitingEntry = new Map<Id, Set<() => void>>();

  /** Let go of anybody whose entry the server has now answered for. */
  const arrivals = () => {
    for (const [entry, waiting] of awaitingEntry) {
      if (!map.has(entry)) continue;
      awaitingEntry.delete(entry);
      waiting.forEach((there) => there());
    }
  };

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
   * exactly the behaviour this replaced: one 404, logged, once.
   */
  const knownToTheServer = (entry: Id, within = 30_000): Promise<void> =>
    new Promise<void>((there) => {
      if (map.has(entry)) return there();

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

  const applied = (event: import("./contract").StreamEvent) => {
    map = confirmed.applied(map, event);
    if (event.type === "write") content.forget(event.id);
    bytes.forget(queue.evict([event.transaction]));
    recomputed();
    arrivals();
    readied(map.get(event.id));
  };

  const entryAt = (path: paths.Path) => {
    const entry = index.at(path);
    if (entry === undefined) throw new Error(`No such entry: ${path}`);
    return entry;
  };

  /**
   * The offset is stamped HERE rather than at each mint, so that every
   * transaction this client sends carries one and none can be forgotten. It is
   * per-transaction and not per-connection because an outbox filled offline in
   * one zone may only be replayed after landing in another -- see
   * `Transacted.offset` on the wire.
   *
   * Queued work leaves the outbox when the STREAM carries it, not when the
   * response acknowledges it -- those are different moments, and dropping it
   * at the first one opens a window where the entry is in neither the outbox
   * nor the confirmed map, so a file blinks out of the tree just after it is
   * created. A rejection is the one answer no event will ever follow, so that
   * is one of the two this evicts itself; a draft, which was never going to
   * become content, is the other.
   */
  const submit = async (
    submitted: Submitted,
    payload?: string | Uint8Array,
    mime = TEXT,
  ): Promise<Response> => {
    const request = { ...submitted, offset: offset() };
    /**
     * Hashed, queued, and only then stored. The row that NAMES the payload
     * goes down first, because the two orders fail differently: bytes with no
     * row are work that is gone and cannot be noticed, a row with no bytes is
     * work that is gone and says so. Only one of those can be told to a user.
     */
    const digest = payload === undefined ? undefined : await digestOf(payload);
    queue.capture(request, digest);
    if (payload !== undefined) await bytes.put(payload, digest);
    if (payload !== undefined)
      content.remember(request.transaction, heldAs(payload, mime));
    recomputed();
    const response = await transport.submit(workspace, request);
    answered(request.transaction);
    if (settledHere(response)) {
      if (response.rejected && response.reason === UNSOUND) sync.nudge();
      bytes.forget(queue.evict([request.transaction]));
      recomputed();
    }
    return response;
  };

  /**
   * A write names bytes by hash, so the bytes have to be stored before the
   * write that names them -- and storing is idempotent, so a retry is free.
   */
  const staged = async (
    payload: string | Uint8Array,
    mime: string,
  ): Promise<Body> => {
    if (isText(payload)) return { type: "text", content: payload };
    const hash = await digestOf(payload);
    await transport.store(workspace, hash, payload, mime);
    return { type: "binary", hash, size: payload.byteLength, mime };
  };

  /**
   * Every mutation is minted, then sent. The two halves are separate because
   * the caller needs the first before the second has happened: `submit`
   * announces the change it makes before the request leaves.
   */
  /**
   * Content writes go through here rather than straight to `submit`, because
   * they are the one op whose token can be invalidated by this client's OWN
   * work in flight. See `writes.ts`.
   */
  /**
   * Entries whose create has been sent and not yet answered.
   *
   * Creates do not go through the pump -- `submit` puts them on the wire as
   * soon as they are minted -- so this is the only thing that knows a write
   * has a create in front of it. See `Wiring.landed`.
   */
  const creating = new Map<Id, Promise<unknown>>();

  const flight = writes.pump({
    queue,
    bytes,
    send: (request) => transport.submit(workspace, request),
    announced: recomputed,
    remembered: content.remember,
    token: (entry) => map.get(entry)?.content_version ?? null,
    unsound: () => sync.nudge(),
    /**
     * The same door Initialize reports through. Which path FINDS the loss is
     * an accident of whether the stream happened to drop, so a consumer that
     * implements one has implemented both.
     */
    lost: options.lost,
    landed: (entry) => creating.get(entry),
  });

  const written = (
    entry: Metadata,
    payload: string | Uint8Array,
    mime: string,
    draft = false,
    shared = false,
  ): Submitting => {
    const seen = entry.content_version;
    if (seen == null) throw new Error(`Not a file: ${entry.name}`);
    const transaction = mint();
    /**
     * The token here is the one the CACHE knows, and it is only a starting
     * point: `flight` chooses what actually goes on the wire, because by the
     * time this leaves there may be a write of this client's own in front of
     * it that the confirmed view has not heard about yet.
     */
    const settled = (async () => {
      const answer = await flight.write(
        entry.id,
        {
          op: "write",
          transaction,
          id: entry.id,
          content_version: seen,
          content: await staged(payload, mime),
          draft,
          shared,
        } as Write,
        payload,
        mime,
      );
      answered(transaction);
      return answer;
    })();
    return { transaction, settled };
  };

  const sync = loop.run(
    {
      reconcile: async () => {
        /**
         * What cannot be read is dropped BEFORE the batch goes, not after.
         * Its bytes are gone, so it can never be sent however many times this
         * comes round -- and leaving it in place used to stop everything
         * behind it from being sent either.
         */
        const { presented, unreadable } = await outbox.presenting(
          queue.entries(),
          queue,
          bytes,
        );
        if (unreadable.length > 0) {
          bytes.forget(
            queue.evict(unreadable.map(({ transaction }) => transaction)),
          );
          options.lost?.(unreadable);
        }
        const snapshot = await transport.initialize(workspace, presented);
        /**
         * Replay is an answer like any other, and it used to be the one that
         * was not written down. A draft sent during Initialize left the queue
         * and was recorded nowhere, so a client that had reloaded called its
         * own landed work unsettled for ever -- which is exactly the question
         * a consumer asks before handing a snapshot to anybody else.
         */
        const answers = [
          ...snapshot.applied,
          ...snapshot.rejected.map(({ transaction }) => transaction),
        ];
        answers.forEach(answered);
        bytes.forget(queue.evict(answers));
        map = confirmed.snapshot(snapshot.entries);
        recomputed();
        // The other door `map` changes by, so anybody waiting to hear that
        // their entry exists has to be let go here as well as in `applied` --
        // a reconnect that arrives as a snapshot is otherwise a wait that only
        // its timeout ends.
        arrivals();
        snapshot.entries.forEach(readied);
        flight.resume();
        return snapshot.token;
      },
      follow: (token, alive, until) =>
        new Promise<void>((ended) => {
          const done = () => (subscription.close(), ended());
          const subscription = transport.follow(workspace, token, {
            alive,
            event: applied,
            failed: done,
          });
          until.addEventListener("abort", done, { once: true });
        }),
    },
    options.timing,
  );

  return {
    id: workspace,
    entries: () => shown.view,
    index: () => index,
    watch: (changed) => (
      listeners.add(changed),
      () => listeners.delete(changed)
    ),

    read: (path) => content.read(entryAt(path)),
    holding: (path) => content.holding(entryAt(path)),
    /**
     * Straight to the transport, past the cache. The cache is keyed by the
     * token an entry is CURRENTLY at, which is exactly the version this is
     * never asked about -- and reconciling is rare enough that a read costs
     * less than a second cache keyed a second way.
     */
    at: async (entry, version) => {
      /**
       * The outbox first, because it holds versions the server has never
       * heard of. Asking the wire for one of those gets a 404, which is the
       * right answer to the wrong question: this client is the only place
       * that write exists, and it is right here.
       *
       * Safe for every other caller. A room reconciling asks about versions
       * it read off the STREAM, and those are applied by definition -- they
       * cannot be sitting in this queue.
       */
      const queued = queue.find(version);
      if (queued !== undefined) {
        const text = await outbox.textOf(queued, queue, bytes);
        return { kind: "text", text };
      }
      return transport.content(workspace, entry, version);
    },

    history: async (entry, asking = {}) => {
      /**
       * Queued work is only in front of the FIRST page. Later pages reach
       * further back than anything this client is still holding, so putting
       * the outbox in front of each would repeat it down the list.
       */
      const first = asking.before === undefined;
      try {
        const said = await transport.history(workspace, entry, asking);
        return {
          versions: first
            ? merged(queue.entries(), entry, said.versions)
            : said.versions.map((one) => one as Told),
          more: said.more,
          told: true,
        };
      } catch {
        /**
         * THE CASE THIS FEATURE IS MOST FOR. Somebody who cannot reach the
         * server is exactly the person asking where their work went, and the
         * answer is in the outbox -- which is here. Refusing to show it
         * because the other half is unreachable would withhold the only half
         * that was ever at risk.
         *
         * `told` is false so a reader can say the list is partial rather than
         * letting it look like the whole history.
         */
        return {
          versions: first ? merged(queue.entries(), entry, []) : [],
          more: false,
          told: false,
        };
      }
    },

    tutor: {
      ask: (asking) =>
        transport.ask(workspace, {
          ...asking,
          text: asking.text,
          /** Minted here when a caller does not, so a retry is free. */
          message: asking.message ?? mint(),
          offset: asking.offset ?? offset(),
        }),
      hear: (token) => transport.hear(workspace, token),
      toolAnswered: (token, call, answer) =>
        transport.toolAnswered(workspace, token, call, answer),
      said: (asking) => transport.conversation(workspace, asking),
    },

    assets: {
      put: async (bytes, mime, purpose) => {
        const digest = await digestOf(bytes);
        await transport.storeAsset(workspace, digest, bytes, mime, purpose);
        return digest;
      },
      get: (digest) => transport.fetchAsset(workspace, digest),
    },

    room: {
      /**
       * WAITS FOR THE ENTRY TO EXIST before asking for its room. A room is
       * opened the moment a file is opened, and a file made seconds ago may
       * still be ahead of the server -- see `knownToTheServer`.
       */
      settle: async (entry) => {
        await knownToTheServer(entry);
        return transport.settleRoom(workspace, entry);
      },
      warm: (entry) => transport.warmRoom(workspace, entry),
      stored: (entry, version) => transport.roomStored(workspace, entry, version),
      handOver: (entry, update) => transport.handOver(workspace, entry, update),
    },

    snapshot: (entries, { stored = new Map(), confirmedOnly = false } = {}) => {
      const transaction = mint();
      const ours = new Set<string>(stored.values());
      /** The newest write this client has made for an entry, if any. */
      const onScreen = (id: Id) =>
        confirmedOnly
          ? undefined
          : (stored.get(id) ?? queue.chain(id).at(-1)?.request.transaction);
      const seen = entries
        .map((id) => (confirmedOnly ? map.get(id) : (map.get(id) ?? shown.view.get(id))))
        .filter((held): held is Metadata => held !== undefined)
        .map((held) => ({
          id: held.id,
          name_version: held.name_version,
          parent_version: held.parent_version,
          deleted_version: held.deleted_version,
          content_version: onScreen(held.id) ?? held.content_version ?? null,
        }));
      type Seen = (typeof seen)[number];

      const sent = (named: Seen[]) =>
        submit({
          op: "snapshot",
          transaction,
          /**
           * The transaction names an entry because every transaction does. A
           * snapshot is about the workspace rather than about one of them, so
           * this is the first it holds -- enough for the server to scope it,
           * and never read as the subject.
           */
          id: named[0]?.id ?? transaction,
          entries: named,
        } as Submitted);

      /** This client's own work, named here, that the server has not answered. */
      const waiting = [
        ...new Set(
          seen
            .flatMap((one) => [
              one.name_version,
              one.parent_version,
              one.deleted_version,
              one.content_version,
            ])
            .filter(
              (version): version is string =>
                version !== null &&
                !recorded.has(version) &&
                (ours.has(version) || queue.find(version) !== undefined),
            ),
        ),
      ];
      // Nothing to wait for goes into the outbox at once, as it always did.
      if (waiting.length === 0) return { transaction, settled: sent(seen) };

      const within = options.snapshotWaits ?? SNAPSHOT_WAITS;
      const settled = (async () => {
        const late = new Set<string>();
        await Promise.all(
          waiting.map(async (version) => {
            if (!(await heard(version, within))) late.add(version);
          }),
        );
        const named = seen.flatMap((one): Seen[] => {
          const where = [one.name_version, one.parent_version, one.deleted_version];
          // An entry the server has not heard of at all: nothing to name.
          if (where.some((version) => late.has(version))) return [];
          if (one.content_version !== null && late.has(one.content_version))
            return [{ ...one, content_version: map.get(one.id)?.content_version ?? null }];
          return [one];
        });
        return sent(named);
      })();
      return { transaction, settled };
    },

    executed: (entry, snapshot, outputs, ok) => {
      const transaction = mint();
      const settled = submit({
        op: "execute",
        transaction,
        id: entry,
        snapshot,
        outputs: plainly(outputs),
        ok,
      } as Submitted);
      return { transaction, settled };
    },

    restore: async (entry, version) => {
      const held = await transport.content(workspace, entry, version);
      if (held.kind !== "text")
        throw new Error(
          `Version ${version} of this file is ${held.mime}, and putting bytes ` +
            "back is a copy rather than a write. Not yet supported.",
        );
      /**
       * An ordinary write even when a document speaks for this entry, and
       * rule one is why that is allowed rather than in spite of it: the rule
       * closes the door on text that CAME OUT OF AN EDITOR, because typing it
       * back in creates new characters and the same work survives twice.
       * This text came out of the server's own history. Nobody's document
       * holds a second copy of it, so it is diffed in exactly as a script's
       * write is -- and the room hears about it the same way, by the server
       * carrying it in.
       */
      return written(heldEntry(entry), held.text, TEXT);
    },

    write: (path, payload, mime = TEXT) => {
      const entry = index.at(path);
      if (entry === undefined) return created(path, payload, mime);
      refuseIfShared(entry.id, path);
      return written(entry, payload, mime);
    },

    rescue: (entry, text) => {
      const held = shown.view.get(entry);
      const seen = held?.content_version;
      // Nothing to follow means nothing the server would accept, and there is
      // no time here to go and find out what it should have been.
      if (held === undefined || seen == null) return;
      /**
       * THE NOTE FIRST, THE REQUEST SECOND, and the order is the point.
       *
       * `stash` is synchronous, so it has finished by the time the next line
       * runs; the request may never be made at all -- no network, a server
       * that is down, a browser that decided this page had had enough. Doing
       * the certain thing before the uncertain one is what makes the text
       * survive the cases `keepalive` cannot reach.
       */
      stash(workspace, { entry, basis: seen, text, at: Date.now() });
      void transport
        .submit(
          workspace,
          {
            op: "write",
            transaction: mint(),
            id: entry,
            content_version: seen,
            content: { type: "text", content: text },
            draft: false,
            offset: offset(),
          } as Submitted,
          { keepalive: true },
        )
        .catch(() => undefined);
    },

    recovered: async () => {
      const answer: Recovery = { replayed: [], landed: [], contested: [] };
      for (const note of stashed(workspace)) {
        const held = shown.view.get(note.entry);

        /**
         * Gone, or too old to act on without being asked.
         *
         * A fortnight is not a judgement about how long work matters; it is
         * how long a note that nobody ever came back for should be allowed to
         * sit in a store this small before it is somebody else's problem.
         */
        if (held === undefined || Date.now() - (note.at ?? 0) > STALE_MS) {
          forget(workspace, note.entry);
          continue;
        }

        /**
         * NOBODY HAS WRITTEN SINCE. Then the difference between the note and
         * the file is this person's own last few seconds of typing, and
         * nothing else -- which is exactly what makes replaying it safe.
         */
        if (held.content_version === note.basis) {
          void written(held, note.text, TEXT).settled.catch(() => undefined);
          forget(workspace, note.entry);
          answer.replayed.push(note.entry);
          continue;
        }

        /**
         * Somebody has. Usually that somebody is the rescue write this note
         * was taken beside, which landed after all -- so the file already
         * says what the note says, and the note has done its job by being
         * unnecessary. Asked of the CONTENT rather than the version, because
         * the version moving is what both cases look like.
         */
        try {
          const now = await content.read(held);
          if (now?.kind === "text" && now.text === note.text) {
            forget(workspace, note.entry);
            answer.landed.push(note.entry);
            continue;
          }
        } catch {
          /* Cannot say. Then it is contested, which is the careful answer. */
        }

        /**
         * KEPT, NOT APPLIED. Something else is on top of this file, and
         * writing the note over it would be this session taking away work it
         * never saw. The note stays where it is so it can be offered.
         */
        answer.contested.push({ entry: note.entry, text: note.text });
      }
      return answer;
    },

    cleared: (transactions) => transport.cleared(workspace, transactions),

    keep: (entry, payload, mime = TEXT) => written(heldEntry(entry), payload, mime, true),

    shares: (entry, payload, mime = TEXT, { inRoom = false } = {}) =>
      written(heldEntry(entry), payload, mime, false, inRoom),

    create: (path, payload, mime = TEXT) => created(path, payload, mime),

    folder: (path) => {
      const entry = mint();
      const transaction = mint();
      const settled = submit({
        op: "create",
        transaction,
        id: entry,
        type: "folder",
        name: paths.base(path),
        parent: parentOf(path),
        content: null,
      });
      return { entry, transaction, settled };
    },

    move: (from, to) => {
      const entry = entryAt(from);
      const transaction = mint();
      const settled = submit({
        op: "move",
        transaction,
        id: entry.id,
        name: paths.base(to),
        name_version: entry.name_version,
        parent: parentOf(to),
        parent_version: entry.parent_version,
      });
      return { transaction, settled };
    },

    remove: (path) => {
      const entry = entryAt(path);
      const transaction = mint();
      const settled = submit({
        op: "delete",
        transaction,
        id: entry.id,
        seen: {
          name_version: entry.name_version,
          parent_version: entry.parent_version,
          deleted_version: entry.deleted_version,
          content_version: entry.content_version ?? null,
        },
      });
      return { transaction, settled };
    },

    /**
     * Read off the CONFIRMED map rather than off the outbox, and the
     * difference matters. A transaction the outbox has never heard of is not
     * settled -- it is one this client has not got round to queueing, or one
     * whose bytes died with a tab, and answering "portable" for either would
     * be answering for something that does not exist anywhere.
     *
     * Every transaction a snapshot names is a property token of something it
     * was showing, so a token standing in the confirmed map is exactly the
     * question "has the server told me about this", asked completely.
     *
     * Plus everything the server has answered for, which the confirmed map
     * cannot speak to: drafts, refusals, and writes a later write has moved
     * past.
     */
    unsettled: (transactions) => {
      const settled = currentVersions();
      for (const transaction of recorded) settled.add(transaction);
      return [...transactions].filter(
        (transaction) => !settled.has(transaction),
      );
    },

    /**
     * Warming stops with the workspace: its debouncer holds timers and page
     * listeners, and a stopped workspace warming content nobody will read is
     * a request made on behalf of something that no longer exists.
     */
    stop: () => (warm.stop(), flight.stop(), sync.stop()),
    nudge: sync.nudge,
  };

  function currentVersions(): Set<Transaction> {
    const held = new Set<Transaction>();
    for (const entry of map.values()) {
      held.add(entry.name_version);
      held.add(entry.parent_version);
      held.add(entry.deleted_version);
      if (entry.content_version != null) held.add(entry.content_version);
    }
    return held;
  }

  function heldEntry(entry: Id): Metadata {
    const held = shown.view.get(entry);
    if (held === undefined) throw new Error(`No such entry: ${entry}`);
    return held;
  }

  /**
   * Named rather than boolean, because the mistake this catches is somebody
   * reaching for the obvious method, and the error has to say which one is
   * not obvious.
   */
  function refuseIfShared(entry: Id, path: paths.Path): void {
    if (options.shared?.(entry) !== true) return;
    throw new Error(
      `${path} has a shared document open, so its text reaches the file ` +
        "through that document. Type into it, or call `shares` if you ARE " +
        "it. Writing text around it would say the same work twice.",
    );
  }

  function parentOf(path: paths.Path): Id | null {
    const holder = paths.parent(path);
    return holder === "" ? null : entryAt(holder).id;
  }

  function created(
    path: paths.Path,
    payload: string | Uint8Array,
    mime: string,
  ): Creating {
    const entry = mint();
    const transaction = mint();
    const parent = parentOf(path);
    const settled = (async () =>
      submit(
        {
          op: "create",
          transaction,
          id: entry,
          type: "file",
          name: paths.base(path),
          parent,
          content: await staged(payload, mime),
        },
        payload,
        mime,
      ))();

    /**
     * Recorded BEFORE this returns, so it is already there when the caller
     * writes to the file on the next line -- which is what somebody making a
     * file and typing into it does. Registering it inside the async work
     * above would leave exactly the gap this closes.
     *
     * Rejections are folded away because this is an ordering barrier and not
     * an answer: whoever asked for the create is holding `settled` and hears
     * about a refusal there.
     */
    const there = settled.then(
      () => undefined,
      () => undefined,
    );
    creating.set(entry, there);
    void there.then(() => {
      if (creating.get(entry) === there) creating.delete(entry);
    });

    return { entry, transaction, settled };
  }
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of this module (`e2e/clients/run.mts`).
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  afterAReload,
  atVersions,
  creating,
  foldersAndDeletes,
  forwarded,
  historyOf,
  keeping,
  keepingADeletedFile,
  opened,
  readingAcrossWrites,
  recovering,
  refusedMove,
  replayedOnReconnect,
  rescuing,
  rescuingNothing,
  rescuingOffline,
  restoring,
  restoringBytes,
  roomAfterAReconnect,
  roomCalls,
  roomForANewFile,
  roomGivesUp,
  sharedRefusesWrite,
  sharing,
  startsOver,
  tutoring,
  writingANewPath,
  writingBytes,
  writingOnTheNextLine,
  writingWhileCreating,
  snapshotBehindAWrite,
  snapshotConfirmedOnly,
  snapshotGivesUpWaiting,
  snapshotOfStored,
  snapshotWithNothingToWaitFor,
} from "./workspace.harness";

declare namespace connect {
  /** a fresh client reconciles, and sees the server's tree and its files */
  export type Opened = Expect<
    Invoke<typeof opened, []>,
    "=",
    { paths: ["lib", "main.py"]; read: true; asked: ["MAIN"] }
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
  export type Creating = Expect<
    Invoke<typeof creating, []>,
    "=",
    {
      synchronous: true;
      shown: ["lib", "lib/new.py", "main.py"];
      appeared: 1;
      sent: { op: "create"; name: "new.py"; parent: "LIB" };
      readBack: "hi";
      askedTheServer: 0;
      afterTheStream: ["accepted"];
    }
  >;

  /**
   * Undo is not an operation here, it is a recomputation: a refused move
   * snaps back on its own, and the change that takes it back says so (only
   * the parent: the name never changed).
   */
  export type RefusedMove = Expect<
    Invoke<typeof refusedMove, []>,
    "=",
    {
      during: ["lib", "lib/main.py"];
      after: ["lib", "main.py"];
      answer: true;
      takenBack: ["reparented"];
    }
  >;

  /**
   * Rule one, enforced: content from an editor moves as a CRDT update, so
   * writing text around an open shared document would say the same work
   * twice. The error names the method that is not obvious.
   */
  export type SharedRefusesWrite = Expect<
    Invoke<typeof sharedRefusesWrite, []>,
    "=",
    "main.py has a shared document open"
  >;
}

declare namespace connect.rescue {
  /**
   * THE NOTE FIRST, THE REQUEST SECOND. The note is already in storage when
   * the request is asked for, because the request may never be made at all
   * and the note is the half that cannot fail. And the request is made before
   * anything yields -- a page being torn down does not run a continuation --
   * as a keepalive write against the token the file was showing.
   */
  export type NoteFirst = Expect<
    Invoke<typeof rescuing, []>,
    "=",
    {
      notesWhenAsked: 1;
      beforeYielding: 1;
      keepalive: true;
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "the last few seconds"; draft: false };
      note: { entry: "MAIN"; basis: "V-1"; text: "the last few seconds" };
    }
  >;

  /**
   * Nothing to follow is nothing the server would accept: a folder has no
   * content token and an unknown entry has no token at all, and there is no
   * time here to find out what it should have been.
   */
  export type NothingToFollow = Expect<Invoke<typeof rescuingNothing, []>, "=", { sent: 0; notes: 0 }>;

  /**
   * With no network the request fails, and it fails quietly -- a page going
   * away has nobody to tell -- and the note is what the next session finds.
   */
  export type Offline = Expect<
    Invoke<typeof rescuingOffline, []>,
    "=",
    { threw: false; notes: ["typed on a train"] }
  >;
}

declare namespace connect.recovered {
  /**
   * Every kind of note, and what the next session does with it.
   *
   * Replayed only where nobody has written since -- then the difference is
   * this person's own last seconds, and putting it back takes nothing away.
   * Where the file moved on to exactly the note's text, the rescue write
   * landed after all and the note was only a spare. Where it moved on to
   * something else, or the server cannot say what it holds, the note is
   * CONTESTED and kept to be offered: writing it would take away work this
   * session never saw. An entry that is gone, and a note a fortnight old
   * (even one nobody has written over), are dropped.
   */
  export type EveryKind = Expect<
    Invoke<typeof recovering, []>,
    "=",
    {
      replayed: ["MAIN"];
      landed: ["SAME"];
      contested: [{ entry: "THEIRS"; text: "mine" }, { entry: "BROKEN"; text: "unreadable" }];
      sent: [{ id: "MAIN"; against: "V-1"; text: "typed last"; draft: false }];
      notesLeft: ["THEIRS", "BROKEN"];
    }
  >;
}

declare namespace connect.restore {
  /**
   * A NEW WRITE, not a rewind: the old text goes out against the token that
   * is current NOW, so it is refused if somebody moved the file on. And it is
   * allowed on a file a shared document speaks for, because rule one closes
   * the door on text that came out of an editor, and this came out of the
   * server's own history.
   */
  export type NewWrite = Expect<
    Invoke<typeof restoring, []>,
    "=",
    {
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "what it said then"; draft: false };
      sameTransaction: true;
      rejected: false;
    }
  >;

  /** putting bytes back is a copy rather than a write: refused, and nothing sent */
  export type Bytes = Expect<
    Invoke<typeof restoringBytes, []>,
    "=",
    { refused: "Version PIC of this file is image/png"; sent: 0 }
  >;
}

declare namespace connect.keep {
  /**
   * A draft is recorded without becoming the file's content. It leaves the
   * outbox on its answer (no event will follow it) and that answer is written
   * down; the file still reads as it did; and the token it presented is NOT
   * consumed, so the write that eventually shares the work presents the same
   * one rather than one the server never issued.
   */
  export type Draft = Expect<
    Invoke<typeof keeping, []>,
    "=",
    {
      answer: { rejected: false; draft: true };
      queuedAfterDraft: 0;
      recorded: true;
      read: "server's MAIN";
      wire: [
        { id: "MAIN"; against: "V-1"; text: "reached nobody"; draft: true },
        { id: "MAIN"; against: "V-1"; text: "reached everybody"; draft: false },
      ];
    }
  >;

  /**
   * BY ENTRY, NOT BY PATH, and this is the case it exists for: a file
   * deleted underneath somebody has no path left to name, and that is
   * exactly when their unstored work needs keeping.
   */
  export type DeletedUnderneath = Expect<
    Invoke<typeof keepingADeletedFile, []>,
    "=",
    { pathGone: true; kept: { id: "MAIN"; against: "V-1"; text: "unstored work"; draft: true } }
  >;
}

declare namespace connect.content {
  /**
   * Content across writes. While this client's write is queued, the file
   * still reads as the server last said -- the token is the server's, and
   * the cache must not be told a write landed before it did (an editor
   * holding the buffer knows better, and is the consumer's to prefer). Once
   * the stream carries it, it is in hand at once and nobody is asked: the
   * cache remembered it under the transaction it would be recorded as.
   * Somebody else's write is a token nobody here holds, and is asked for.
   */
  export type AcrossWrites = Expect<
    Invoke<typeof readingAcrossWrites, []>,
    "=",
    {
      whileQueued: "server's MAIN";
      ownConfirmed: "new text";
      askedForOwn: 0;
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
      queued: { kind: "text"; text: "only here" };
      askedForQueued: 0;
      older: { kind: "text"; text: "older" };
    }
  >;

  /**
   * A write names bytes by hash, so the bytes are stored first, under the
   * hash the write then names.
   */
  export type Bytes = Expect<
    Invoke<typeof writingBytes, []>,
    "=",
    {
      order: ["submit after 1 stored"];
      stored: { mime: "application/octet-stream" };
      content: { type: "binary"; hash: true; size: 2; mime: "application/octet-stream" };
    }
  >;
}

declare namespace connect.write {
  /**
   * A write waits for its file's create. Creates go on the wire the moment
   * they are minted and writes go through the pump, so nothing else orders
   * the two -- and a write that overtakes its create is refused `no such
   * entry`, taking the text somebody typed with it. Once the create is
   * answered, the write goes against the create's own transaction, the only
   * name the file's content has yet.
   */
  export type AfterItsCreate = Expect<
    Invoke<typeof writingWhileCreating, []>,
    "=",
    { beforeTheAnswer: ["create"]; afterTheAnswer: ["create", "write"]; against: "the create" }
  >;

  /**
   * LOOKS WRONG, pinned as it is. A file made and written BY PATH on the very
   * next line -- the case `created` says it registers its barrier early for
   * -- is not found: the create is only captured into the outbox after its
   * payload has been hashed, so the path is not in the index yet, and `write`
   * makes a SECOND create for a new entry with the same name. The text goes
   * to that one, not to the file the caller is holding. (By entry it is no
   * better: `shares(made.entry)` throws `No such entry` in the same gap.)
   */
  export type OnTheNextLine = Expect<
    Invoke<typeof writingOnTheNextLine, []>,
    "=",
    [{ op: "create"; entry: "another" }, { op: "create"; entry: "the one made" }]
  >;

  /** a path nobody holds is a create, under the parent the path names, and shows at once */
  export type NewPath = Expect<
    Invoke<typeof writingANewPath, []>,
    "=",
    { op: "create"; type: "file"; name: "fresh.py"; parent: "LIB"; paths: ["lib", "lib/fresh.py", "main.py"] }
  >;

  /** a folder shows before it is answered; a delete presents every token it saw */
  export type FoldersAndDeletes = Expect<
    Invoke<typeof foldersAndDeletes, []>,
    "=",
    {
      shown: ["lib", "lib/sub", "main.py"];
      create: { op: "create"; type: "folder"; name: "sub"; parent: "LIB"; content: null };
      remove: {
        op: "delete";
        id: "MAIN";
        seen: { name_version: "V-1"; parent_version: "V-1"; deleted_version: "V-1"; content_version: "V-1" };
      };
    }
  >;

  /**
   * `shares` is the route rule one leaves open, and it takes an ENTRY: the
   * document holds an id, and the file has been renamed under it. Only the
   * room itself says the text is already in the room; a panel storing text
   * the room has not got leaves it false.
   */
  export type Shares = Expect<
    Invoke<typeof sharing, []>,
    "=",
    {
      paths: ["lib", "renamed.py"];
      wire: [
        { id: "MAIN"; text: "from the room"; shared: true },
        { id: "MAIN"; text: "from a panel"; shared: false },
      ];
    }
  >;
}

declare namespace connect.history {
  /**
   * Queued work is in front of the FIRST page, and only that one -- a later
   * page reaches further back than anything still queued. Offline, the
   * queued half is still shown, because somebody who cannot reach the server
   * is exactly the person asking where their work went; `told` is false so
   * the list does not pass for the whole history.
   */
  export type Merged = [
    Expect<
      Invoke<typeof historyOf, [asking: "first"]>,
      "=",
      {
        versions: [{ transaction: "the write"; standing: "queued" }, { transaction: "V-1"; standing: "applied" }];
        more: true;
        told: true;
      }
    >,
    Expect<
      Invoke<typeof historyOf, [asking: "offline"]>,
      "=",
      { versions: [{ transaction: "the write"; standing: "queued" }]; more: false; told: false }
    >,
    Expect<
      Invoke<typeof historyOf, [asking: "later"]>,
      "=",
      { versions: [{ transaction: "V-0"; standing: "applied" }]; more: false; told: true }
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
  export type Replayed = Expect<
    Invoke<typeof replayedOnReconnect, []>,
    "=",
    {
      caller: "offline";
      keptWhileOffline: [true];
      replayed: [{ id: "MAIN"; against: "V-1"; text: "typed offline"; draft: false; mine: true }];
      keptAfterwards: 0;
      recorded: true;
      sentByThePump: 0;
    }
  >;

  /**
   * The outbox a previous page load left is presented to the first
   * Initialize. A row whose bytes are gone can never be sent, so it is said
   * out loud through `lost` and dropped BEFORE the batch goes rather than
   * stopping everything behind it.
   */
  export type AfterAReload = Expect<
    Invoke<typeof afterAReload, []>,
    "=",
    {
      presented: [{ transaction: "TX-KEPT"; id: "MAIN"; against: "V-1"; text: "typed before the reload"; draft: false }];
      lost: ["TX-LOST"];
      sentByThePump: 0;
    }
  >;

  /**
   * A token the server never issued means this client's state is unsound,
   * and it starts over at Initialize -- by either route a request takes. An
   * ordinary refusal is a conflict, not a reason to.
   */
  export type Unsound = [
    Expect<
      Invoke<typeof startsOver, [reason: "the version presented was never issued", via: "move"]>,
      "=",
      { reconciled: 1 }
    >,
    Expect<Invoke<typeof startsOver, [reason: "stale", via: "move"]>, "=", { reconciled: 0 }>,
    Expect<
      Invoke<typeof startsOver, [reason: "the version presented was never issued", via: "write"]>,
      "=",
      { reconciled: 1 }
    >,
  ];
}

declare namespace connect.room {
  /**
   * WAITS FOR THE ENTRY TO EXIST. A file made a moment ago may still be
   * ahead of the server, and asking for its room then gets a truthful 404
   * that nothing retries. The wait ends on the stream event that confirms
   * the create -- which the change feed does not announce, because it
   * changes nothing anybody can see.
   */
  export type WaitsForTheEntry = Expect<
    Invoke<typeof roomForANewFile, []>,
    "=",
    { beforeTheStream: 0; answer: "V-ROOM"; asked: [["WS-1", true]] }
  >;

  /** a reconnect that arrives as a snapshot is the other door, and lets the wait go too */
  export type OrTheSnapshot = Expect<
    Invoke<typeof roomAfterAReconnect, []>,
    "=",
    { beforeTheSnapshot: 0; answer: "V-ROOM" }
  >;

  /**
   * IT GIVES UP AND GOES ANYWAY. A refused create is never confirmed, and a
   * room hanging in "opening" for ever is worse than one 404, logged, once.
   */
  export type GivesUp = Expect<
    Invoke<typeof roomGivesUp, []>,
    "=",
    { justBefore: 0; atThirtySeconds: 1; answer: "V-ROOM" }
  >;

  /** an entry the server holds is asked about at once; the rest of the host is scoped to this workspace */
  export type Host = Expect<
    Invoke<typeof roomCalls, []>,
    "=",
    {
      settled: "V-ROOM";
      calls: [
        ["settleRoom", "WS-1", "MAIN"],
        ["warmRoom", "WS-1", "MAIN"],
        ["roomStored", "WS-1", "MAIN", "V-2"],
        ["handOver", "WS-1", "MAIN", [1, 2, 3]],
      ];
    }
  >;
}

declare namespace connect.forwarded {
  /** an asset is named by its sha256, which `put` returns; drafts are cleared on the server, not here */
  export type AssetsAndCleared = Expect<
    Invoke<typeof forwarded, []>,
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
        ["cleared", "WS-1", ["TX-1", "TX-2"]],
      ];
    }
  >;

  /**
   * A question's id is minted here when the caller sends none -- a fresh one
   * each time, so a retry that sends the same one is the caller's choice --
   * and the clock's offset filled in. Whatever the caller did send is kept.
   */
  export type Tutor = Expect<
    Invoke<typeof tutoring, []>,
    "=",
    {
      minted: ["string", true];
      offsets: ["filled", 61];
      given: "M-1";
      rest: [
        ["hear", "WS-1", "K"],
        ["toolAnswered", "WS-1", "K", "C-1", { ok: true }],
        ["conversation", "WS-1", { limit: 5 }],
      ];
    }
  >;
}

/**
 * What a snapshot names: the code on screen, which is this client's newest
 * write for each file, not the version the server has confirmed. Runs were
 * linked to, and the tutor was shown, the code before the student's last few
 * saves whenever those saves were still on their way.
 */
declare namespace connect.snapshot {
  /**
   * A write in flight is named, and the snapshot WAITS for its answer --
   * writes to a file go out on their own, and one overtaken would be named
   * before the server had heard of it. Refused, it is still named: the
   * server keeps a refused write and rebuilds it like any other.
   */
  export type BehindAWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["accepted"]>,
    "=",
    { beforeTheAnswer: ["write"]; after: ["write", "snapshot"]; named: "the write"; rejected: false }
  >;
  export type BehindARefusedWrite = Expect<
    Invoke<typeof snapshotBehindAWrite, ["refused"]>,
    "=",
    { beforeTheAnswer: ["write"]; after: ["write", "snapshot"]; named: "the write"; rejected: false }
  >;

  /** What the caller just sent -- here a draft -- is named, and waited for. */
  export type Stored = Expect<
    Invoke<typeof snapshotOfStored, []>,
    "=",
    { beforeTheAnswer: ["write"]; named: "the draft" }
  >;

  /** Nothing of this client's own unanswered: it goes into the outbox at once. */
  export type NothingToWaitFor = Expect<
    Invoke<typeof snapshotWithNothingToWaitFor, []>,
    "=",
    { op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;

  /** The fallback: what the server has confirmed, sent without waiting. */
  export type ConfirmedOnly = Expect<
    Invoke<typeof snapshotConfirmedOnly, []>,
    "=",
    { op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;

  /**
   * The wait is bounded. A write still unanswered is named at the confirmed
   * version, and a file whose create was never answered is left out: late
   * and approximate is worth more than a snapshot that never goes.
   */
  export type GivesUpWaiting = Expect<
    Invoke<typeof snapshotGivesUpWaiting, []>,
    "=",
    { waited: true; op: "snapshot"; content: "V-1"; entries: ["MAIN"] }
  >;
}
