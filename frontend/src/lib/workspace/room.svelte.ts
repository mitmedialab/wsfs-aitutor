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
import { RoomStore } from "./room-store";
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
    if (rooms.isSpeaking({ attached: this.attached, behind: this.#behind }))
      return undefined;
    return {
      message: this.attached ? "catching up" : "not reaching anybody",
      passing: true,
      sayable: true,
    };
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
   * Standing down is what happens when even that cannot be answered, because
   * then there is genuinely nothing this room knows.
   */
  async #findOut(transaction: contract.Transaction): Promise<void> {
    try {
      await this.#catchUpAfter(transaction);
    } catch {
      this.#behind = true;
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
    const { whenLoaded, stop } = this.rooms.persist(this.entry, this.doc);
    this.#stopKeeping = stop;
    await whenLoaded;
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
   */
  async storeWhatNobodyStored(): Promise<void> {
    if (!this.speaks) return;
    const path = this.rooms.path(this.entry);
    if (path === undefined) return;
    const payload = await this.rooms.workspace.read(path);
    if (payload?.kind !== "text") return;
    if (payload.text === this.text.toString()) return;
    await this.store();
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
   * The write is claimed BEFORE it is sent, because the answer may never come
   * -- and the server reads that claim to tell a write the room made from one
   * it did not, which is what stops its own text being carried back in.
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
   */
  attach(): Promise<void> {
    return (this.#pendingAttach ??= this.#attachProvider());
  }

  async #attachProvider(): Promise<void> {
    const { provider, leave } = this.rooms.enter(this.entry, this.doc);
    this.#provider = provider;
    this.#leave = leave;
    this.awareness = provider.awareness;
    this.#ahead = provider.ahead();
    this.#unwatch = provider.watch(() => (this.#ahead = provider.ahead()));
    try {
      await this.#waitForSync(provider);
    } catch (reason) {
      // Cleared so a later attempt is allowed to try again rather than
      // resolving instantly against the promise that failed.
      this.#pendingAttach = undefined;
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
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  attachAgainAfterGivingUp,
  attachTwiceAtOnce,
  hearOwnWriteBeforeItsAnswer,
  hearWhileDetached,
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
}
