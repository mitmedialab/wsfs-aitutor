/**
 * What a workspace is to whoever holds one: what `connect` takes
 * (`Options`), the `Workspace` it hands back, and what its calls answer --
 * `Submission`, `Creation` and the rest. Types only; `connect` is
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
  OpenedDocument,
  Transaction,
  Transcript,
  StatedOrigin,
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
   * Whose client this is, as the server names people. An id can be used by
   * somebody else before what waits here under it was sent: with this, that is
   * not taken for this client's own having arrived (SYNCING.md, rule 18). Left
   * out, every event under a waiting id is.
   */
  user?: Id;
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
};

/**
 * What a snapshot names for each entry, beyond what the server has confirmed.
 */
export type SnapshotBasis = {
  /**
   * Per entry, the version whose text is on the caller's screen: one that the
   * file was at, or a write or draft the caller has just sent, which may not
   * have reached the outbox yet. Applied, kept or refused, the server can
   * rebuild any of them.
   */
  versionsOnScreen?: ReadonlyMap<Id, Version>;
};

/**
 * A listener is handed what changed. Consumers that only need to know THAT
 * something did can keep ignoring the argument.
 */
export type ChangeListener = changes.Watcher;
/** Told of each version a file is given, and of which of its documents it is, if it has one. `isAnew`: said of every file after a reconnect, whether or not it is news. */
export type DocumentListener = (write: { entry: Id; version: Version; document?: Id; isAnew?: boolean }) => void;

/** What somebody typing in an open file has on screen, as it is saved. */
export type Typed = {
  /** The text on screen, to the letter. It is stored as it is, whatever the file says by then. */
  text: string;
  /** Which of the file's documents it was typed in. */
  document: Id;
  /** The newest version of the file that the document is known to have in it. */
  since: Version;
  /** What the document has that no answered save had, as a Yjs update. */
  update: Uint8Array;
  /** Why it is saved now. It says so wherever it waits, and in the file's history. */
  origin: StatedOrigin;
};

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

/**
 * A save, or a text to be kept beside its file. `settled` is over with the first
 * try, whose caller may have somebody to tell. `answered` is what the server says
 * IN THE END, on whichever try and by whichever way. It is pending until then,
 * and rejects only if this will never be sent.
 */
export type Saving = Submission & { answered: Promise<Response> };

/** A create also names the entry it is bringing into existence. */
export type Creation = Submission & { entry: Id };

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
  /**
   * WHICH VERSION THIS CLIENT SHOWS a file at, and its text if that is in hand:
   * its own save from the moment it is made, or a write of its own that still
   * follows the version the server has, and otherwise that version. What `read`
   * answers, what a snapshot names and what is compared with an editor are all
   * this one. Undefined for an entry nobody knows.
   */
  shown: (entry: Id) => { version: Version | null; payload: Payload | undefined } | undefined;
  /** The same, once its text is here: a version and what that says, in one answer. Rejects as `read` does. */
  showing: (entry: Id) => Promise<{ version: Version | null; payload: Payload }>;
  /** What a file said at exactly `version`, if that is in hand: never a save that waits, whoever is shown it. */
  cachedAt: (entry: Id, version: Version) => Payload | undefined;
  /** Have the text of the version that a file is at fetched, if it isn't in hand. One that failed is not fetched again by itself. */
  warm: (entry: Id) => void;
  /**
   * What one file held at one version.
   *
   * `read` answers for a file as it stands. This answers for a version by name,
   * as History shows them.
   *
   * By entry rather than by path: the caller is holding a room open on an id,
   * and the file may have been renamed since the version it is asking about.
   *
   * `kept`: the row of a history that keeps it (`HistoryVersion.kept`), if it
   * has one. By its id alone it may be somebody else's version.
   */
  at: (entry: Id, version: Version, kept?: Id | null) => Promise<Payload>;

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
  restore: (entry: Id, version: Version, kept?: Id | null) => Promise<Submission>;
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
   * All that the server has of a file's Yjs document, for a page that Hocuspocus
   * can't be reached from. Waits first, up to 30s, for the server to have heard
   * of an entry created here. Rejects for a file that is no text.
   */
  openDocument: (entry: Id) => Promise<OpenedDocument>;
  /**
   * What version each file is at, from here on: at each write, and for every file
   * once after a reconnect. Hears of a write before `watch` does.
   */
  followDocuments: (listener: DocumentListener) => () => void;
  /**
   * From here on `textOf` says what each file says that is open here and can be
   * typed in. It is asked when the server has a file no more, though nobody
   * deleted it: a backup from before it was made was put back. The file is then
   * made again, from that.
   */
  readOpenFiles: (textOf: (entry: Id) => string | undefined) => () => void;
  /**
   * The tutor: ask it something, hear the answer, read back what was said.
   *
   * Grouped, and here rather than reached for directly, because these are
   * scoped by workspace and authorized like everything else, and a caller holding this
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
   * token and cannot conflict; what it can be refused for is naming nothing
   * the server has. It is dropped then.
   *
   * WHAT IS ON SCREEN, NOT WHAT IS CONFIRMED. A snapshot says which code a run
   * executed, or which code the tutor is shown for a question, and both are
   * the text in front of the user. Each entry's content is therefore named as
   * what the caller has on screen (`versionsOnScreen`), and otherwise as the
   * version it is shown at (`shown`). The confirmed version alone would link a
   * run to the code before the last few seconds of typing. And the newest write in
   * the outbox may be one that nobody is shown: a draft, or one that somebody
   * else's version came before.
   *
   * IT IS IN THE OUTBOX FROM THE MOMENT IT IS TAKEN, and waits for none of the
   * writes it names: the server keeps the name of one it has not had, and reads
   * it back once it is there, however it ruled. Only what was made here goes
   * first (`create`). `settled` rejects when it was sent and got no answer; it is
   * sent again then, and if the page dies, by the next one. Whoever needs the
   * server to have the writes as well asks `whenAnswered`.
   *
   * A write that this browser lost before it was sent (`Options.onLoss`) stays
   * named: the server says that it never came, and shows nothing in its place.
   */
  snapshot: (entries: Id[], basis?: SnapshotBasis) => Submission;
  /**
   * Once the server has answered every write and save made here to these files
   * until now. Pending for as long as there is no connection, and for ever if one
   * was lost: set a limit.
   */
  whenAnswered: (entries: Id[]) => Promise<void>;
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
   * names. In a file somebody has open, the server makes the change in its
   * document, beside what they typed.
   *
   * It is made from what this client shows the file to say at this moment, or from
   * `madeFrom`: the version that its writer read, who may have taken a while since.
   * If the file is at another by then, the server refuses it and keeps what it says.
   */
  write: (
    path: paths.Path,
    content: string | Uint8Array,
    mime?: string,
    madeFrom?: Version,
  ) => Submission;
  /**
   * Record this without making it the file's content.
   *
   * For what an editor showed when its file was deleted, became bytes or got
   * another document. The token it presents is not consumed.
   *
   * BY ENTRY, NOT BY PATH, and that is the case it exists for: a file being
   * deleted underneath somebody is exactly when their unstored work needs
   * keeping, and by then it has no path to name.
   *
   * `origin`: what made its author save it. `write`, unless it is given.
   */
  keep: (
    entry: Id,
    content: string | Uint8Array,
    mime?: string,
    origin?: StatedOrigin,
  ) => Saving;
  /**
   * Save what somebody typing in an open file has on screen. The file shows it
   * here from now on.
   *
   * THE SERVER KEEPS THE TEXT TO THE LETTER, under the transaction's id, and that
   * is what a snapshot names: what this person saw, whoever typed meanwhile and
   * whatever becomes of it. It is what the file says, too, if it was typed on
   * the version the file is at. If not, it is answered as a draft is, and what
   * the file says is worked out from its document. A save of another `document`
   * than the file has is refused ({@link OTHER_DOCUMENT}), and its text kept all
   * the same. BY ENTRY, because the document holds an id and the file may have
   * been renamed under it since.
   */
  save: (entry: Id, typed: Typed) => Saving;
  /**
   * THE LAST ATTEMPT, made as the page goes: what is on screen and in no answered
   * save. Every step of an ordinary save is an `await`, and a document
   * being torn down does not run what comes after one. So this makes a note of
   * it (`stash.ts`) and one request that outlives the page, before anything can
   * yield. Nobody here learns whether that landed: `recover` asks, in the next
   * page.
   *
   * `transaction` names the save that holds just this, if one is still on its
   * way: the server takes it once however often it arrives.
   */
  rescue: (entry: Id, typed: Typed, transaction?: Transaction) => void;
  /** The same, for what is on screen of a file that is no text any more: kept beside it, as `keep` does. */
  rescueBeside: (entry: Id, text: string, transaction?: Transaction) => void;

  /**
   * Send what pages that are gone had still to save, again until each has an
   * answer or this workspace is stopped. Answers which files have something in
   * their author's history by that, and not in them.
   */
  recover: () => Promise<{ inHistory: Id[] }>;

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
   * What the server says IN THE END of a change just made here, on whichever try
   * and by whichever way: as `Saving.answered`, for any of them. For somebody who
   * may not be told that a change failed which is still going to be made, as a
   * program is. To be asked for in the turn the change is made in. Rejects only
   * when the change will never be sent.
   */
  outcome: (submission: Submission) => Promise<Response>;
  /**
   * Nobody wants this change any more: no request with it is made from now on, not
   * even as the next try of one that was turned away, and its `outcome` rejects
   * (`Withdrawn`). It can still be made, if a request with it was on its way already.
   * It is sent all the same if something was made here on top of it.
   */
  withdraw: (transaction: Transaction) => void;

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
