/**
 * Joining one file's shared document, for the widget and for the suite.
 *
 * WHAT THIS NO LONGER DOES is most of what it used to. A client used to hear
 * that its file had moved, read the file at two versions, diff them, and type
 * the difference into its own document -- which creates NEW characters, so
 * when the original author's edits arrived carrying their own identity, both
 * copies survived and the file said everything twice.
 *
 * Text is now carried into a room by the server, once, and reaches every
 * member as an ordinary update. What is left here is the provider, the rule
 * about when this client may write the file back, the one thing only a
 * reader can find out -- that the file stopped being text at all -- and
 * carrying in what a person typed before their editor was bound (`carryIn`).
 *
 * The `Room` class is here. Beside it: `rooms.ts` (`Rooms`, every room a
 * workspace holds), `room-types.ts` (what a room is given and what it
 * answers), `room-text.ts` (a shared text made to say something, and
 * `carryIn`), `room-store.ts` (a room's text written back, or kept as a
 * draft) and `room-record.ts` (every update logged, for browser checks). The
 * types and the text's functions are exported from here as they always were;
 * `Rooms` is imported from `rooms.ts`.
 */
import * as Y from "yjs";

import { contract, rooms } from "../wsfs";
import { record } from "./room-record";
import { isStoredAs, RoomStore } from "./room-store";
import { CONTENT } from "./room-text";
import type { Provider, Replacement, OutgoingWrite, Trouble, WriteResult } from "./room-types";
import type { Rooms } from "./rooms";

export { become, carryIn, merge } from "./room-text";
export type {
  Enter,
  HeldWrite,
  Host,
  Persist,
  Provider,
  Replacement,
  OutgoingWrite,
  Trouble,
  WriteResult,
} from "./room-types";

/** How many times opening a file joins its room before giving up on `Room.joinTheWhole`. */
const JOINS = 3;

/** One file's room, and what it knows about the file underneath it. */
export class Room {
  readonly doc = new Y.Doc();

  /**
   * Whether an editor may bind to this room's text.
   *
   * FALSE UNTIL THE DOCUMENT HAS BEEN RECEIVED, and that is the whole reason
   * it exists. `MonacoBinding` makes the editor say whatever the `Y.Text` says
   * the moment it is constructed -- so binding an empty document does not show
   * an empty file, it MAKES one, and the next store writes that over the real
   * thing.
   */
  ready = $state(false);

  /**
   * Set once the file stopped being text this room could show.
   *
   * Terminal, and not a repair: a room holding a `Y.Text` has nothing to merge
   * bytes into. What the user is looking at is now a picture of a file that no
   * longer exists, and this is what says so.
   */
  replacement = $state<Replacement | undefined>(undefined);

  /** Reaching the others right now. Reactive, because a banner depends on it. */
  attached = $state(false);

  /**
   * The provider's awareness while there is a provider -- a new one after
   * every reconnect, which is why it is state: whatever shows other people's
   * cursors has to follow it.
   */
  awareness = $state.raw<unknown>();

  /**
   * How far opening this room has got.
   *
   * Opening is four waits in a row and any of them can be the one that never
   * finishes. Without this, all four look identical from outside: a promise
   * that has not settled and a file that never binds.
   */
  openStage = $state("not started");

  /**
   * Heard something while detached, and has not caught up since.
   *
   * Nothing more is remembered, deliberately: whatever happened while the room
   * was away is ONE gap between what it holds and what the file says, and the
   * server closes a gap of any size in one go.
   */
  #behind = $state(false);

  #provider: Provider | undefined;
  #leave: (() => void) | undefined;
  #unwatch: (() => void) | undefined;
  #stopKeeping: (() => Promise<void>) | undefined;
  #keepAsThePageGoes: ((update: Uint8Array) => void) | undefined;

  /** Its text written back, or kept when it may not be: see `room-store.ts`. */
  readonly #roomStore = new RoomStore(this);
  /**
   * The attach in flight, so that a second caller waits for the first.
   *
   * Returning early on "a provider exists" is not the same question: a
   * provider that has been constructed but has not yet received the document
   * is exactly the state everything here is careful not to act in.
   */
  #pendingAttach: Promise<void> | undefined;

  constructor(
    readonly entry: string,
    readonly rooms: Rooms,
  ) {
    if (import.meta.env?.DEV && typeof window !== "undefined" && (window as unknown as { __record?: boolean }).__record) record(entry, this.doc);
    this.doc.on("update", () => this.#roomStore.noteChange());
  }

  /** The shared text an editor binds to. Bind only once `ready`. */
  get text(): Y.Text {
    return this.doc.getText(CONTENT);
  }

  /**
   * The version this room's text descends from, as the host last said.
   *
   * Held here rather than in the document. It is bookkeeping, the host is the
   * only thing that decides it, and a document is an expensive place to keep
   * anything that changes every time somebody saves.
   */
  base = $state<string | null>(null);

  /**
   * Whether this room may answer for the file, and write it back.
   *
   * A room that cannot reach the others holds text they have not been given.
   * Storing it makes the server tell them about a write whose content is still
   * in flight, and nothing good follows from that -- see `rooms.isSpeaking`.
   */
  get speaks(): boolean {
    return this.#withheld === undefined;
  }

  /**
   * Why this room may not write the file back, if it may not.
   *
   * The rule, whole. `speaks` is this being absent, and `trouble` is the part
   * of it worth interrupting somebody about -- which is not the same set, and
   * conflating them is what made the editor jump on every keystroke.
   */
  get #withheld(): (Trouble & { sayable: boolean }) | undefined {
    if (this.replacement !== undefined)
      return {
        message: "this file is not text any more",
        passing: false,
        sayable: true,
      };
    // Before what is still being handed over, which holds nothing back: with the
    // service away that lasts, and would hide that the file has something this
    // room's text lacks. See `Room.StoreBehindTheFile`.
    if (!rooms.isSpeaking({ attached: this.attached, behind: this.#behind }))
      return {
        message: this.attached ? "catching up" : "not reaching anybody",
        passing: true,
        sayable: true,
      };
    if (this.#ahead)
      return {
        message: "still handing over what you typed",
        passing: true,
        /**
         * NOT SAID. This is the healthy path: it is true for a fraction of a
         * second after every burst of typing, and it means the client is
         * doing exactly what it should. Telling somebody about it while they
         * type is noise -- and a notice that appears and disappears that
         * often is worse than noise if it moves anything.
         */
        sayable: false,
      };
    return undefined;
  }

  /**
   * What stands between this room and the file that is worth telling the
   * person at the keyboard, if anything. Undefined while all is well, and
   * also for the fraction of a second after typing while it is handed over.
   *
   * Reactive, because a person typing into a document that is reaching
   * nobody should be told so -- and because the alternative to one answer is
   * two, one for the rule and one for the banner, drifting apart.
   */
  get trouble(): Trouble | undefined {
    const pending = this.#withheld;
    if (pending === undefined || !pending.sayable) return undefined;
    return { message: pending.message, passing: pending.passing };
  }

  /**
   * Holding text the server has not got, so nobody else can have it either.
   *
   * Storing now would have the server tell the others about a write whose
   * content is still in flight, and carry it into their document -- and then
   * this client's own copy would arrive and say it a second time.
   */
  #ahead = $state(false);
  /** How far the service had this document when it last had all of it: what is handed over as the page goes is the rest. */
  #confirmedState: Uint8Array | undefined;

  /** Whether the service has yet to confirm something typed here. */
  get isHandingOver(): boolean {
    return this.#ahead;
  }

  /**
   * The stream says this entry's content moved.
   *
   * A DETACHED ROOM DOES NOT ACT. Everything it might do -- learning the file
   * turned binary, asking the server to bring the room up to date -- is done
   * on the way back in, and doing it now would act on a document that is about
   * to be merged with everybody else's.
   */
  hear(transaction: contract.Transaction) {
    // See `Room.WriteWhileDetached`.
    if (!this.attached) {
      this.#behind = true;
      return;
    }
    void this.#checkWrite(transaction).catch(() => this.#findOut(transaction));
  }

  /**
   * READING THE FILE IS HOW A ROOM FINDS OUT IT IS OVER. Nothing in a token
   * says whether it names text or bytes, so this read is the first moment
   * anybody here can know -- and it is the only reason a client reads a
   * version it did not ask for.
   */
  async #checkWrite(transaction: contract.Transaction) {
    const payload = await this.rooms.workspace.at(this.entry, transaction);
    if (payload.kind === "binary") {
      await this.standDown(transaction, payload.mime);
      return;
    }
    await this.#catchUpAfter(transaction);
  }

  /**
   * Catch up once the server has `transaction`, when it is this tab's own.
   *
   * A write this tab made outside the room -- a restored version, a file a
   * program wrote -- is heard the moment it is queued, before the server has
   * it. Catching up then finds the server where it was and carries nothing,
   * and the answer, when it comes, announces nothing (it confirms work this
   * client already did). The room would show the old text until reloaded,
   * and the next thing typed in it would be typed into that.
   * (`Room.CatchUpAfterOwnWrite`; found by `tour/record/student-restores-a-version.mjs`.)
   */
  async #catchUpAfter(transaction: contract.Transaction) {
    await this.rooms.workspace.answered(transaction);
    await this.catchUp();
    this.#roomStore.noteChange();
  }

  /**
   * The read that would have said whether this file is still text did not
   * come back.
   *
   * Routinely benign: the token can name a write of this client's own that
   * the server has not issued as a version yet, and reading a version nobody
   * has heard of is refused. So the answer is to ASK AGAIN -- have the server
   * bring the room up to whatever the file now says -- rather than to stand
   * down, which would leave the room mute for ever over a request that was
   * never going to be answered.
   *
   * When even that cannot be answered there is genuinely nothing this room
   * knows, so it says nothing until it does, and goes on asking. Nobody else
   * would: the file may not change again. See `Room.HeardAfterAnOutage`.
   */
  async #findOut(transaction: contract.Transaction): Promise<void> {
    try {
      await this.#catchUpAfter(transaction);
    } catch {
      this.#behind = true;
      this.#roomStore.askAgainLater();
    }
  }

  /**
   * Bring back what this machine was holding.
   *
   * Before anything else, so that a document which was ahead when the tab
   * closed is ahead again when it opens -- rather than looking empty and
   * being filled with something older.
   */
  async recall(): Promise<void> {
    if (this.#stopKeeping !== undefined) return;
    const { whenLoaded, stop, keepAsThePageGoes } = this.rooms.persist(this.entry, this.doc);
    this.#stopKeeping = stop;
    this.#keepAsThePageGoes = keepAsThePageGoes;
    await whenLoaded;
  }

  /**
   * Put what this machine was holding into the room, by way of the host.
   *
   * A page that lost its connection and was closed leaves its typing twice:
   * in this document, and as saves the next visit sends. The host then finds
   * a file ahead of its room, and brings the room to the file's text in
   * characters of its own; this document arrives after with the ones that were
   * typed, and the file says it all twice. So the host has the document first.
   * It merges once, however many ways it arrives.
   *
   * Not waited on for ever, and no reason to keep anybody out of the file: a
   * host that refuses it is asked to open the room all the same. See
   * `Rooms.OpenAfterTypingOffline`.
   */
  async handOverWhatWasKept(): Promise<void> {
    if (this.rooms.readonly || Y.encodeStateVector(this.doc).length === 1) return;
    try {
      await this.rooms.host.handOver(this.entry, Y.encodeStateAsUpdate(this.doc));
    } catch (reason) {
      console.warn(`room ${this.entry}: this machine's copy was not handed over`, reason);
    }
  }

  /**
   * Store work that reached the room and never reached the file.
   *
   * The last session's typing can sit at the room's rung and no further: it
   * was shared, so nobody lost it while the room was alive, and then everyone
   * closed before a store landed. It survives only until the room is evicted.
   *
   * Whoever opens the file next is the one who can still see it, so they are
   * the one who stores it. Free when there is nothing to do, which is almost
   * always.
   *
   * ONLY FROM A DOCUMENT THAT HAS EVERYTHING THE FILE SAYS, or what differs is
   * not work nobody stored but work this document lacks, and storing it puts
   * an older text back over a newer one. `Rooms.open` asks `joinTheWhole`
   * first, and `RoomStore.noteChange` makes sure of it.
   *
   * Resolves to whether there was anything to store. Never for somebody who
   * may only read: the server would refuse it.
   */
  async storeWhatNobodyStored(): Promise<boolean> {
    if (!(await this.isUnstored())) return false;
    await this.store();
    return true;
  }

  /** What was typed here last, while it is only in a draft. See `Rooms.close`. */
  get heldDraft(): contract.Transaction | undefined {
    return this.#roomStore.heldDraft;
  }

  /** The last save made here, while it is unanswered. See `Rooms.close`. */
  get waitingSave(): contract.Transaction | undefined {
    return this.#roomStore.waitingSave;
  }

  /** Whether the file says something else than this document, which may write it. */
  async isUnstored(): Promise<boolean> {
    if (!this.speaks || this.rooms.readonly) return false;
    const text = await this.#fileText();
    return text !== undefined && !isStoredAs(this.text.toString(), text);
  }

  /** Once the document and its file are still, see that they say the same. See `RoomStore.noteChange`. */
  checkOnceQuiet(): void {
    this.#roomStore.checkOnceQuiet();
  }

  /**
   * Having joined, make sure this document has everything the file says;
   * false when that could not be made sure of.
   *
   * The host saw to it that the room had it all before this joined
   * (`Host.open`). What can be missing is a write that landed since: the host
   * has put it in the room by the time it says so, and it is still on its way
   * here. Joining again is what brings it for certain. So is it for a room
   * nothing was ever put in, under a file that says something: the service
   * lost it a moment ago.
   *
   * Throws when the room stays empty. The file then goes on being shown
   * without one, and nobody types into a blank page.
   *
   * See `Rooms.OpenBesideAProgram` and `Rooms.OpenALostRoom`.
   */
  async joinTheWhole(): Promise<boolean> {
    for (let joins = 1; ; joins += 1) {
      const joinedAt = this.base;
      await this.catchUp();
      const isEmpty = Y.encodeStateVector(this.doc).length === 1 && (await this.#fileText());
      if (!isEmpty && this.base === joinedAt) return true;
      if (joins === JOINS) {
        if (isEmpty) throw new Error("the room came back empty");
        return false;
      }
      this.detach();
      this.base = await this.rooms.host.open(this.entry);
      await this.attach();
    }
  }

  /** What the file says as this workspace has it, or undefined when that is not text. */
  async #fileText(): Promise<string | undefined> {
    const path = this.rooms.path(this.entry);
    const payload = path === undefined ? undefined : await this.rooms.workspace.read(path);
    return payload?.kind === "text" ? payload.text : undefined;
  }

  /** Since when this room has held text that its file does not say. See `RoomStore`. */
  unstoredSince(options?: { own?: boolean }): number | undefined {
    return this.#roomStore.unstoredSince(options);
  }

  /**
   * Whether what others type can arrive right now. Asked rather than
   * watched: not every service says when its connection drops.
   */
  get isLive(): boolean {
    return this.#provider?.synced ?? false;
  }

  /** Whether everything said while this room was away has reached it. */
  get isCaughtUp(): boolean {
    return !this.#behind;
  }

  /** Resolves once everything typed here has reached the room. */
  async waitForHandOver(): Promise<void> {
    await this.#provider?.waitForHandOver();
  }

  /** Have the server bring this room up to whatever the file now says. */
  async catchUp(): Promise<void> {
    this.base = await this.rooms.host.settle(this.entry);
    this.#behind = false;
  }

  /**
   * Store what the document says as a version.
   *
   * The write itself says that the room made it (`inRoom`), rather than a note
   * sent after it, because the answer may never come -- and the server reads
   * that to tell a write the room made from one it did not, which is what
   * stops the room's own text being carried back in.
   */
  send(): OutgoingWrite {
    return this.#roomStore.send();
  }

  /**
   * Waits for what this client is holding to reach the server, then stores.
   *
   * Storing text that is still on its way is the whole hazard: the server
   * would see a write whose content the room does not have, carry it in, and
   * then this client's own copy would arrive and say it twice. Typing and
   * immediately storing is the ORDINARY case, so this waits rather than
   * refusing -- `send` is the one that refuses, and by then there is nothing
   * left to wait for.
   */
  async store(): Promise<WriteResult> {
    if (this.attached) await this.#provider?.waitForHandOver();
    const outgoing = this.send();
    if (outgoing.held) {
      await outgoing.settled;
      return outgoing;
    }
    const answer = await outgoing.settled;
    return {
      held: false,
      transaction: outgoing.transaction,
      rejected: answer.rejected,
    };
  }

  /**
   * The page is going, with typing the server has not answered for: the file
   * is written with what this room says, in a request that outlives the page.
   *
   * The write is marked as the room's own, so the room has to have the text.
   * What it has not confirmed yet is handed over beside it, by the one route
   * that outlives the page too; it merges once, however many ways it arrives.
   * Neither arrives without a network, so it is kept on this machine first.
   */
  storeAsThePageGoes() {
    const missing = this.#ahead ? Y.encodeStateAsUpdate(this.doc, this.#confirmedState) : undefined;
    if (missing) this.#keepAsThePageGoes?.(missing);
    if (this.replacement !== undefined || !this.isCaughtUp) return;
    if (missing) void this.rooms.host.handOver(this.entry, missing, { keepalive: true }).catch(() => undefined);
    this.rooms.workspace.rescue(this.entry, this.text.toString(), { inRoom: true });
  }

  /**
   * Bytes landing over this file from somewhere local -- a kernel, a tool.
   *
   * The remote case arrives through `hear` and is found out by reading the
   * file. This is the same conclusion reached one step earlier, by a caller
   * that already has the bytes in its hand and knows they are not text.
   */
  yieldToBytes(at: contract.Version, mime: string): Promise<void> {
    return this.standDown(at, mime);
  }

  /**
   * The file stopped being this room's text, and the room goes quiet.
   *
   * WHAT WAS ON SCREEN IS PUT SOMEWHERE FIRST. A room holding a `Y.Text` has
   * nothing to merge bytes into and nothing to say about a file that is gone,
   * so this is terminal -- and terminal without keeping the text would mean a
   * deletion or a kernel's output silently taking work its author never
   * stored. Nobody chose that; it just happened to them.
   */
  async standDown(at: contract.Version, mime: string | null): Promise<void> {
    if (this.replacement !== undefined) return;
    const keptTransaction = await this.#roomStore.keepWhatWasShowing();
    this.replacement = { entry: this.entry, at, mime, keptTransaction };
  }

  /**
   * Join the collaboration service and wait for the document, up to 30s.
   *
   * Callers at the same time share one attempt; after a failed one, the next
   * call tries again. See `Room.SharedAttach` and `Room.AgainAfterGivingUp`.
   *
   * Never for a room put down meanwhile, as when its file is closed while the
   * host has yet to answer: nothing would put it down again, and it would stay
   * joined, and its person be seen in the file, for as long as the page is open.
   */
  attach(): Promise<void> {
    return (this.#pendingAttach ??= this.#attachProvider());
  }

  async #attachProvider(): Promise<void> {
    if (this.isClosing) throw new Error("the room is being put down");
    const { provider, leave } = this.rooms.enter(this.entry, this.doc);
    this.#provider = provider;
    this.#leave = leave;
    this.awareness = provider.awareness;
    let wasLive = false;
    const look = () => {
      this.#ahead = provider.ahead();
      if (provider.synced && !this.#ahead) this.#confirmedState = Y.encodeStateVector(this.doc);
      if (wasLive && !provider.synced) this.#roomStore.handOverWhatMayBeLost();
      wasLive = provider.synced;
    };
    look();
    this.#unwatch = provider.watch(() => (look(), this.checkOnceQuiet()));
    try {
      await this.#waitForSync(provider);
    } catch (reason) {
      // Put down, so that a later attempt tries again rather than resolving
      // instantly against the promise that failed, and does not leave this
      // provider connected beside its own.
      this.detach();
      throw reason;
    }
    this.attached = true;
  }

  #waitForSync(provider: Provider): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("never synced")), 30_000);
      const ready = () => (clearTimeout(timer), resolve());
      if (provider.synced) return ready();
      provider.once("synced", ready);
    });
  }

  /**
   * The network goes away, and the document does not.
   *
   * Only the provider is torn down. The `Y.Doc` is this client's own, so it
   * goes on taking edits, and when a provider is attached again every one of
   * them syncs -- which is exactly what an unnoticed lapse looks like.
   */
  detach() {
    this.#unwatch?.();
    this.#provider?.destroy();
    this.#leave?.();
    this.#unwatch = undefined;
    this.#ahead = false;
    this.#provider = undefined;
    this.awareness = undefined;
    this.#leave = undefined;
    this.#pendingAttach = undefined;
    this.attached = false;
  }

  /**
   * The network comes back, and the room does not speak straight away.
   *
   * Waited on rather than timed. Asking the server to bring the room up to
   * date while this client is still holding text would have it carry in what
   * is already on its way, and the room would say it twice.
   *
   * NOTHING IN THE APP CALLS THIS. A provider reconnects by itself, and its
   * room stays attached all the while: what notices is `look`, in
   * `#attachProvider`.
   */
  async reattach(): Promise<void> {
    await this.attach();
    await this.#provider?.waitForHandOver();
    await this.#roomStore.clearDrafts();
    await this.catchUp();
  }

  /**
   * Whether this room is on its way out.
   *
   * Set before the flush rather than after it, because the flush is the slow
   * part and shutting a tab and opening the same file again is something a
   * person does inside it. Anybody who finds this room in the register during
   * that window is finding one that is going, and must build its own.
   */
  isClosing = false;

  /**
   * Put the document down, having finished writing it.
   *
   * The flush is awaited before the document is destroyed, because the whole
   * point of the rung below the room is that a tab going away does not take
   * the work with it -- and an update still on its way to storage when the
   * document is torn down is exactly that loss.
   */
  async dispose(): Promise<void> {
    this.isClosing = true;
    this.#roomStore.stopChecking();
    this.detach();
    await this.#stopKeeping?.();
    this.#stopKeeping = undefined;
    this.doc.destroy();
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. The service, host and disk they talk to
// answer in memory: see `room.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  attachAgainAfterGivingUp,
  attachTwiceAtOnce,
  hearOwnWriteBeforeItsAnswer,
  hearWhileDetached,
  leaveWhileAhead,
  loseTheService,
  outlastAnOutage,
  storeBehindTheFile,
  storeOnceTheHostIsBack,
  storeWhatTheFileLacks,
  storeWhileHandingOver,
} from "./room.harness";

declare namespace Room {
  /** two callers attaching at once share one attempt, and join the service once */
  export type SharedAttach = Expect<
    Invoke<typeof attachTwiceAtOnce, []>,
    "=",
    { enterCount: 1; attached: true }
  >;

  /**
   * An attach whose provider never receives the document gives up after 30s,
   * and the NEXT attach tries again rather than being handed the same failure.
   */
  export type AgainAfterGivingUp = Expect<
    Invoke<typeof attachAgainAfterGivingUp, []>,
    "=",
    { first: "never synced"; second: "attached"; enterCount: 2; attached: true }
  >;

  /**
   * A detached room that hears its file was written does not act on it -- it
   * reads nothing -- and may not write the file back until it has attached
   * AND caught up.
   */
  export type WriteWhileDetached = Expect<
    Invoke<typeof hearWhileDetached, []>,
    "=",
    { readThen: 0; speaksOnAttaching: false; speaksAfterCatchingUp: true }
  >;

  /**
   * A write this tab made outside the room (a restored version) is heard
   * the moment it is queued. The room asks the server to carry it in only
   * once the server has answered it: asked before, the server has nothing
   * to carry, and the room shows the old text until the page is reloaded.
   */
  export type CatchUpAfterOwnWrite = Expect<
    Invoke<typeof hearOwnWriteBeforeItsAnswer, []>,
    "=",
    ["answered", "settled"]
  >;

  /**
   * A store sent while the service has yet to confirm what it says -- it is
   * away, say -- hands the document to the host as well. Otherwise nothing
   * more is sent than the store. Either way the store says that the room made
   * it, or the host would carry its text back into the room.
   */
  export type StoreWhileHandingOver = Table<
    typeof storeWhileHandingOver,
    [
      [args: [{ ahead: true }], expected: { stored: [{ text: "typed"; inRoom: true; saysAllItHolds: true }]; handedOver: ["typed"] }],
      [args: [{ ahead: false }], expected: { stored: [{ text: "typed"; inRoom: true; saysAllItHolds: true }]; handedOver: [] }],
    ]
  >;

  /**
   * While the service is away, a room that couldn't ask the host about a write
   * goes on asking, and writes the file again once it knows that it has it all.
   */
  export type StoreOnceTheHostIsBack = Expect<Invoke<typeof storeOnceTheHostIsBack, []>, "=", ["a draft", "the file"]>;

  /**
   * While the service is away, a room goes on writing the file, until it hears
   * of a write that nobody can bring it. From then on its text lacks that
   * one, and stored it would take it out of the file.
   */
  export type StoreBehindTheFile = Expect<
    Invoke<typeof storeBehindTheFile, []>,
    "=",
    ["kept as a draft", "handed over"]
  >;

  /**
   * The connection drops: what the room says is handed to the host at once,
   * the words the service had confirmed too, and once however often it tries
   * again. A deletion is as much to lose as a word. A room as the host filled
   * it is not sent.
   */
  export type LosingTheService = Table<
    typeof loseTheService,
    [
      [args: [{ typed: "typed " }], expected: ["typed and theirs"]],
      [args: [{ deletes: 4 }], expected: ["theirs"]],
      [args: [{}], expected: []],
    ]
  >;

  /**
   * A file that says less than its room, once both are still, is stored again
   * by whoever has it open, though nobody there made an edit; until then the
   * page says that it is not saved, though it owes nothing of its own. Never
   * by somebody who may only read, nor by a page the others' typing cannot
   * reach, nor before what the host is carrying into the room has come,
   * whether the room was told of that write or finds it by looking. A server
   * that goes on keeping another text is told three times, and the page goes
   * on saying so.
   */
  export type StoredOnceStill = Table<
    typeof storeWhatTheFileLacks,
    [
      [args: [], expected: { stored: ["a\nb\n"]; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: false }],
      [args: [{ isCarriedLate: true }], expected: { stored: ["c\na\nb\n"]; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: false }],
      [args: [{ isCarriedLate: true; isUnheard: true }], expected: { stored: ["c\na\nb\n"]; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: false }],
      [args: [{ readonly: true }], expected: { stored: []; saidMeanwhile: false; owedMeanwhile: false; saidAtTheEnd: false }],
      [args: [{ isLive: false }], expected: { stored: []; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: true }],
      [args: [{ authorBackAfter: 15_000 }], expected: { stored: ["c\na\nb\n"]; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: false }],
      [args: [{ isStubborn: true }], expected: { stored: ["a\nb\n", "a\nb\n", "a\nb\n"]; saidMeanwhile: true; owedMeanwhile: false; saidAtTheEnd: true }],
    ]
  >;

  /**
   * A room that could not be told what its file says goes on asking, though
   * the file never changes again: until it knows, it shows nobody else's
   * write and stores nothing.
   */
  export type HeardAfterAnOutage = Table<
    typeof outlastAnOutage,
    [
      [args: [{ seconds: 90 }], expected: { duringOutage: false; after: true }],
      [args: [{ seconds: 10; fromOutside: true }], expected: { duringOutage: false; after: true }],
    ]
  >;

  /**
   * As the page goes, the file is written with all the room says, as the
   * room's own write; and what the service has not confirmed is handed over
   * beside it -- that, and not the whole document, since a browser takes
   * little from a page that is going. That is also kept on this machine.
   */
  export type AsThePageGoes = [
    Expect<
      Invoke<typeof leaveWhileAhead, [{ ahead: true }]>,
      "=",
      { handedOver: { missing: "typed last"; keepalive: true }; kept: true; rescued: { text: "confirmed, typed last"; inRoom: true } }
    >,
    Expect<
      Invoke<typeof leaveWhileAhead, [{ ahead: false }]>,
      "=",
      { handedOver: undefined; kept: false; rescued: { text: "confirmed, typed last"; inRoom: true } }
    >,
  ];
}
