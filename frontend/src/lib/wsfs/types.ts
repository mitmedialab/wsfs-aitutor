/**
 * What a workspace is to whoever holds one: what `connect` takes
 * (`Options`), the `Workspace` it hands back, and what its calls answer --
 * `Submission`, `Creation`, `Recovery` and the rest. Types only; `connect` is
 * in `workspace.ts`, which re-exports all of these as it always did.
 */
import type { Store } from "./bytes";
import type * as changes from "./changes";
import type { Payload } from "./content";
import type {
  AnswerEvent,
  ToolAnswer,
  QueryReceipt,
  UserQuery,
  CardChoice,
  SentRead,
  Id,
  Response,
  Transaction,
  Transcript,
  Version,
  WatchedState,
} from "./contract";
import type * as effective from "./effective";
import type { HistoryVersion } from "./history";
import type { OutboxStore, RestoredOutbox } from "./kept";
import type * as loop from "./loop";
import type * as outbox from "./outbox";
import type * as paths from "./paths";
import type { Transport } from "./transport";
// For the docs' {@link connect} only, and erased like every import here.
import type { connect } from "./workspace";

/** What {@link connect} needs to open one workspace. */
export type Options = {
  /** The workspace to open. */
  workspace: Id;
  /** How to reach the server; `http` for a real one. */
  transport: Transport;
  /**
   * What the notes this client leaves in the browser are kept under: this
   * workspace and the person in it (`keepUnder` in `kept.ts`), as for
   * `startPersistence`. The workspace alone if left out.
   */
  keptUnder?: Id;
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
  isShared?: (entry: Id) => boolean;
  /**
   * Where the queue is written down, and what it held when this client last
   * ran. Say nothing and the outbox lives and dies with the page, which loses
   * work and is the default only because a consumer must choose its storage.
   */
  outboxStore?: OutboxStore;
  restoredOutbox?: RestoredOutbox;
  /**
   * Queued work that can never be sent, because the bytes it named are gone.
   *
   * Reported rather than swallowed: it is the one loss this client cannot
   * undo, and a user who is told can retype a paragraph. One that is not told
   * finds out much later, from a file that is missing something.
   */
  onLoss?: (entries: outbox.Unreadable[]) => void;
  /**
   * How long a snapshot waits for the writes it names to be answered before
   * naming what the server has confirmed instead. See `snapshot`.
   */
  snapshotWaitMs?: number;
  /**
   * Two texts made from one, as one: how typing that no document holds is put
   * into a file somebody else has written meanwhile. The consumer's, because
   * its documents already merge this way and the two should agree. Without
   * it, such typing is reported as contested rather than put in.
   */
  merge?: (base: string, ours: string, theirs: string) => string;
};

/**
 * What a snapshot names for each entry, beyond what the server has confirmed.
 */
export type SnapshotBasis = {
  /**
   * Per entry, a write the caller has just sent for it -- applied, kept as a
   * draft, or refused, the server can rebuild any of them. For text that left
   * the editor this instant, which may not have reached the outbox yet.
   */
  storedTransactions?: ReadonlyMap<Id, Transaction>;
  /**
   * Name exactly what the server has confirmed, and wait for nothing: what a
   * snapshot was before it named this client's own writes. The fallback for a
   * snapshot that was refused anyway -- a server older than this client, say.
   */
  confirmedOnly?: boolean;
};

/**
 * A listener is handed what changed. Consumers that only need to know THAT
 * something did can keep ignoring the argument.
 */
export type ChangeListener = changes.Watcher;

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
export type Submission = {
  transaction: Transaction;
  settled: Promise<Response>;
};

/** A create also names the entry it is bringing into existence. */
export type Creation = Submission & { entry: Id };

/**
 * Whether the entry's room already holds the text being written.
 *
 * True only from the room itself. The server then moves the room's standing
 * with the write, so nothing settling in between carries the text back in.
 * A panel storing text the room has not got yet leaves it false.
 *
 * With it, `roomState` is what the room's document here held: its Yjs state
 * vector, in base64. A room that turns out to lack some of the text has then
 * either lost it or had it deleted, and the server can tell which.
 */
export type SharedWriteOptions = { inRoom?: boolean; roomState?: string };

/**
 * One workspace, open: its tree, its files, and every way to change them.
 *
 * Reads answer out of the EFFECTIVE view: what the server has confirmed,
 * with this client's queued work laid over it. So a file shows, moves or
 * disappears the moment it is asked to, and snaps back by itself if the
 * server refuses.
 *
 * Every mutation is queued in the outbox and sent from there, and returns a
 * {@link Submission}: the transaction id at once, the server's answer later.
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
  /** What is left in this browser for a later visit is kept under this: {@link Options.keptUnder}. */
  keptUnder: Id;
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
  watch: (listener: ChangeListener) => () => void;
  /**
   * Be told where the workspace's watched files stand -- the files the app
   * acts on, such as a course's `settings.json` (`backend/wsfs/watch.py`) --
   * as the event stream says it: for each file at once, the newest state
   * heard of it, then each state as it arrives. The stream says each as it
   * opens and again whenever the server checks one, so a listener needs
   * nothing else to stay current. Without `schema`. Returns the unsubscribe.
   */
  followWatchedFiles: (listener: (state: WatchedState) => void) => () => void;

  /**
   * What the file at `path` holds now, from the cache or the server.
   *
   * Undefined for a folder. Throws if nothing is at `path`. A write of this
   * client's own is read back from the moment it is made, unless somebody else
   * has written since: it will be refused then, and this answers with theirs.
   */
  read: (path: paths.Path) => Promise<Payload | undefined>;
  /**
   * What `read` would answer, if it is already in hand: no network, no
   * waiting. Undefined when it would have to fetch. Throws if nothing is at
   * `path`.
   */
  readCached: (path: paths.Path) => Payload | undefined;
  /** What the server last said the file at `path` holds, without this client's own waiting writes, if it is already in hand. */
  readConfirmed: (path: paths.Path) => Payload | undefined;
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
   * Settles once the server has answered `transaction`, when it is a write of
   * this client's own still waiting for an answer -- or after `within`
   * milliseconds, whichever is first. At once for any other transaction.
   *
   * For a room that hears of a write this tab made outside it (a restored
   * version, a file a program wrote): asking the server to carry that write
   * into the room before the server has it carries nothing, and nothing
   * announces the answer when it comes. See `Room.hear`.
   */
  answered: (transaction: Transaction, within?: number) => Promise<void>;
  /**
   * What this file has said, newest first: queued work, then what the server
   * holds -- everything it accepted, and this user's own drafts and refusals.
   *
   * The queued half is the reason this is not just a call: a client with no
   * network still has a history, and it is the half nobody else can rebuild.
   */
  history: (
    entry: Id,
    page?: { before?: string; limit?: number },
  ) => Promise<{ versions: HistoryVersion[]; more: boolean; hasServerAnswered: boolean }>;
  /**
   * Put back what this file said at that version.
   *
   * A NEW WRITE, not a rewind. It presents the token that is current now, so
   * it is refused if somebody moved the file on -- which is right, because
   * restoring over work you have not seen is how a restore loses more than it
   * recovers. The version restored from is still in the history afterwards.
   */
  restore: (entry: Id, version: Version) => Promise<Submission>;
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
   * workspace and authorized like every other -- and a caller holding this
   * object already has both.
   */
  room: {
    /**
     * Make the room exist and fill it, and resolve to the version of the file
     * it holds (null for a file no room can hold). Waits first, up to 30s,
     * for the server to have heard of an entry created here.
     */
    settle: (entry: Id) => Promise<Version | null>;
    /** `settle`, for joining the room: whatever the service lost of it is put back first. See `Transport.openRoom`. */
    open: (entry: Id) => Promise<Version | null>;
    /** Whether the room has all that its file says. See `Transport.isRoomWhole`. */
    isWhole: (entry: Id) => Promise<boolean>;
    /** Have the server fill the room in the background. See `Transport.warmRoom`. */
    warm: (entry: Id) => Promise<void>;
    /** This room's member just wrote the file at `version`. See `Transport.reportRoomStore`. */
    reportStore: (entry: Id, version: Version) => Promise<void>;
    /** Put this client's own update into the room through the server. See `Transport.handOver`. */
    handOver: (entry: Id, update: Uint8Array, options?: { keepalive?: boolean }) => Promise<void>;
  };
  /**
   * The tutor: ask it something, hear the answer, read back what was said.
   *
   * Grouped like `room` and for the same reason -- these are scoped by
   * workspace and authorized like everything else, and a caller holding this
   * object already has both.
   */
  tutor: {
    /**
     * `system`, if sent, is standing instructions for this question -- said
     * after the tutor's own system prompt and before any of the conversation.
     * Per-question and never written down, so a caller that wants it on the
     * next question sends it again. See `UserQuery.system` on the server. The
     * app sends none: how the tutor teaches is the course's and the
     * activity's `TUTOR.md`, which the server reads itself.
     *
     * `model`, if sent, is which model answers this one, by the name its
     * provider gives it -- and it must be one the server offers, which is a
     * short list rather than anything a provider has. Omitted or null means
     * the server's default, which is what every caller sent before this
     * existed. Unlike `system` it IS written down, so a transcript says what
     * answered each turn. See `UserQuery.model` on the server.
     *
     * `thinking`, if sent, is how hard that model should think -- and it must
     * be one of the levels THAT model offers, which is a different set for
     * each of them. A caller learns which from whatever handed it the model
     * in the first place -- for this host, the workspace load; see
     * `endpoints.py`. Omitted means the model's own default, which is the
     * fastest it has, so a caller that never heard of levels asks exactly
     * what it always asked.
     */
    ask: (query: Omit<UserQuery, "message_id"> & { message_id?: Id }) => Promise<QueryReceipt>;
    /** The answer `ask` started, delta by delta; ends after the `ended` delta. */
    hear: (token: string) => AsyncIterable<AnswerEvent>;
    /**
     * Stop the answer to `message`: the tutor says no more, and everybody
     * hearing it hears it end, with what was said. Harmless once it is over.
     */
    stop: (message: Id) => Promise<void>;
    /** Report on a tool the tutor asked this page to use. */
    submitToolAnswer: (token: string, call: string, answer: ToolAnswer) => Promise<void>;
    /**
     * Keep what the person did with a change the tutor offered as a card:
     * applied or dismissed. The transcript gives it back (`Turn.choices`), so
     * a reload shows the card as it was left. Saying it again is harmless.
     */
    submitCardChoice: (cardChoice: CardChoice) => Promise<void>;
    /**
     * What one read that went with the question `message` gave the tutor
     * (`Turn.sent`), made again at the snapshot it was asked at: the text,
     * the picture or the run's output exactly as the tutor was given it.
     */
    readSent: (message: Id, read: SentRead) => Promise<ToolAnswer>;
    /** What one of the tutor's own reads gave it while answering `message`, made again when it was kept by reference. */
    readTool: (message: Id, call: string) => Promise<ToolAnswer>;
    /** This person's conversation in this workspace, newest first, a page at a time. */
    transcript: (page: { before?: string; limit?: number }) => Promise<Transcript>;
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
   * the newest write this client has made for it -- `storedTransactions`, else the newest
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
   * The wait is bounded (`Options.snapshotWaitMs`); a write still unanswered by
   * then is named as the confirmed version, and an entry the server has not
   * heard of at all is left out -- a snapshot that goes late and approximate
   * is worth more than one that never goes.
   */
  snapshot: (entries: Id[], basis?: SnapshotBasis) => Submission;
  /**
   * Record what running a file produced, against a snapshot.
   *
   * Output is only evidence if you can say what it was evidence ABOUT, which
   * is what the snapshot is for.
   *
   * `transaction` names it, for a run named before it ended: recorded twice
   * under one name, it is kept once. `leaving` is for a page that is going:
   * one request that may outlive it, and no place in the outbox, which is
   * written down too late for that.
   */
  recordExecution: (
    entry: Id,
    snapshot: Transaction,
    outputs: unknown[],
    ok: boolean,
    options?: { transaction?: Transaction; leaving?: boolean },
  ) => Submission;
  /**
   * Make the file at `path` say this. Shows at once; sent after any write to
   * the same file still in front of it.
   *
   * A path nobody holds is a create (see `create`), under the parent the path
   * names. Throws, without queueing anything, if a shared document speaks
   * for the file (`Options.isShared`): text reaches that file through its
   * document, or through `writeShared`.
   */
  write: (
    path: paths.Path,
    content: string | Uint8Array,
    mime?: string,
  ) => Submission;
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
  ) => Submission;
  /**
   * The write a shared document makes for the file it speaks for.
   *
   * The same write `write` makes, minus the refusal -- this is the route rule
   * one leaves open, and it takes an ENTRY because the document holds an id
   * and the file may have been renamed under it since.
   */
  writeShared: (
    entry: Id,
    content: string | Uint8Array,
    mime?: string,
    options?: SharedWriteOptions,
  ) => Submission;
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
   * canceled with the document even if it does.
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
   * A duplicate is harmless. The note beside it names its transaction, and
   * the server answers a transaction it has seen with the first answer.
   *
   * `base` is for text no document holds: what the file said when the typing
   * began. The typing is then added to what the file says now, not put in its
   * place; and where that cannot be known without waiting, only the note is
   * left.
   *
   * `inRoom` is for the text of the file's own document, which this computer
   * keeps a copy of (`y-indexeddb`). It leaves no note: whoever opens the file
   * next has the document, and stores it if this did not. And nothing is sent
   * if the write already on its way says the same.
   */
  rescue: (entry: Id, text: string, options?: { base?: string; inRoom?: boolean }) => void;

  /**
   * Keep text that no document holds yet on this computer's disk, in place of
   * the last such note about this file. `base` is what the file said when the
   * typing began. For a page that dies: `recover` acts on it in the next one.
   * See `aside.ts`.
   */
  setAside: (entry: Id, text: string, base: string) => void;
  /** Take that note back: a document has the text now. Never rejects. */
  takeBack: (entry: Id) => Promise<void>;

  /**
   * Act on the notes the last session left behind. See `stash.ts` and `aside.ts`.
   *
   * Called once the first snapshot is in, because every question it asks is
   * about what the server currently holds. Answers what it did, so a caller
   * can say so.
   */
  recover: () => Promise<Recovery>;

  /**
   * These drafts' work has since reached everybody else.
   *
   * Told to the server rather than remembered here: the case worth reporting
   * is a machine that never came back, and a note kept only on that machine
   * goes with it.
   */
  clearDrafts: (transactions: Transaction[]) => Promise<void>;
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
  ) => Creation;
  /** Make a new, empty folder at `path`. Shows at once, like `create`. */
  folder: (path: paths.Path) => Creation;
  /**
   * Rename and/or reparent the entry at `from` so it is at `to`. Refused by
   * the server if somebody else moved it first. Throws if nothing is at
   * `from`, or if the folder `to` names does not exist.
   */
  move: (from: paths.Path, to: paths.Path) => Submission;
  /**
   * Delete the entry at `path`. A folder is tombstoned alone: its contents
   * keep their rows and lose their paths. Refused by the server if the entry
   * changed since this client last saw it. Throws if nothing is at `path`.
   */
  remove: (path: paths.Path) => Submission;
  /**
   * Bring a deleted entry back, a folder with what was deleted with it. By
   * entry, because it has no path, and may not get the one it had: the server
   * says where it goes (`contract.Undelete` on the wire), and the stream says
   * when it is there. So nothing is shown before then, and nothing is queued:
   * it rejects when the server can't be reached, for whoever asked to say so.
   */
  undelete: (entry: Id) => Promise<Response>;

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
   * When the oldest change to this entry that the server has not answered was
   * made (Unix ms), or undefined when it has answered them all.
   *
   * An answer is enough: a change stays queued until the stream carries it,
   * and somebody asking whether their work is saved is not asking that.
   */
  unansweredSince: (entry: Id) => number | undefined;

  /**
   * Close the stream and stop syncing, sending and warming. Queued work stays
   * queued (and kept, if the outbox is durable) for the next `connect`.
   */
  stop: () => void;
  /**
   * Go back through Initialize now: drop the stream if one is open, and skip
   * any backoff. Done here when the server says a token was never issued.
   */
  nudge: () => void;
};

/**
 * What became of the notes a previous session left. See `Workspace.recover`.
 *
 * `replayedEntries` is text that has been put back into the outbox and will arrive;
 * `landedEntries` was already on the server, so the note was only ever a spare copy;
 * `contestedNotes` is the one worth telling somebody about -- the entry moved on
 * without this text, so putting it back would take somebody else's work away,
 * and it has been left where it is instead.
 */
export type Recovery = {
  replayedEntries: Id[];
  landedEntries: Id[];
  /**
   * `inHistory`: the server has the text, as a version of the file it did not
   * take, so it can be read there and is not kept here.
   */
  contestedNotes: { entry: Id; text: string; inHistory: boolean }[];
};
