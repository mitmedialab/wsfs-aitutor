/**
 * What somebody typing in a room has on screen, saved: what `Room.send` does.
 *
 * A SAVE IS WHAT THIS PERSON SAW, to the letter (`Typed.text`), and the server
 * keeps it as that. Snapshots name saves, so nothing here may change the text,
 * wait for anybody else's, or leave a save out.
 *
 * WHAT THE FILE SAYS is another matter: what its document says, which Hocuspocus
 * merges and gives to the server. A save also says it at once, if it was typed on
 * the version the file is at, so nobody waits for Hocuspocus to read what was just
 * typed.
 *
 * TWO THINGS ARE KNOWN HERE, and each only from somebody who can tell:
 *
 * - WHICH VERSION IS IN THIS DOCUMENT (`#proof`). Hearing that the file is at a
 *   version is no proof that its characters are here. The server's answer for the
 *   document is, Hocuspocus's word that what it sent includes the version is
 *   (`include`), and so is the answer that one of this page's own saves became
 *   one. A save names the proven version, however old: on anything newer it would
 *   take out of the file what this page was never sent.
 * - WHAT THE SERVER HAS of this document (`#known`): what it last said it has, and
 *   what it was given since and answered for in the end. Each answer replaces it. As
 *   soon as the server may have been put back to a backup, what it had said before is
 *   worth nothing, and NOTHING IS KNOWN until it has said again what it has. Whose
 *   words are still to be saved, and whether a page that goes has to leave them
 *   behind, is worked out from this alone, and counted nowhere else.
 *
 * AND EACH SAVE CARRIES THE CHARACTERS that the server isn't known to have
 * (`#beyond`), whoever typed them. The server keeps those for Hocuspocus. So it
 * makes no difference to anybody's typing which of the two can be reached: it is
 * in the document once, by the one way or the other or both.
 *
 * One per room, made by the room (`room.svelte.ts`).
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import type { contract, Submission } from "../wsfs";
import { ID_TAKEN, OTHER_DOCUMENT } from "../wsfs/contract";
import { NotStored } from "../wsfs/transport";
import type { Saving, Typed } from "../wsfs/types";
import type { Room } from "./room.svelte";
import { isAsItBegan } from "./seed";

/** How long after a change to look whether what this document has is anywhere else, in ms, and up to as long again at random. */
const QUIET_MS = 2_000;
/** The same while Hocuspocus has all of it, and the file doesn't say it yet. */
const WITH_THE_SERVICE_MS = 5_000;
/** The most that is left between two such looks, or two questions to the backend about an open file. */
export const LONGEST_ASK_MS = 15_000;
const NOTHING = new Uint8Array([0, 0]);

/** What two who have the same document have of it together. */
const together = (one: Y.Snapshot, other: Y.Snapshot): Y.Snapshot => {
  const state = new Map(one.sv);
  for (const [client, clock] of other.sv) state.set(client, Math.max(clock, state.get(client) ?? 0));
  return Y.createSnapshot(Y.mergeDeleteSets([one.ds, other.ds]), state);
};
const hasAllOf = (one: Y.Snapshot, other: Y.Snapshot) => Y.equalSnapshots(together(one, one), together(one, other));
/** What one transaction wrote and took out. */
const changedBy = ({ beforeState, afterState, deleteSet }: Y.Transaction): Y.Snapshot =>
  Y.createSnapshot(deleteSet, new Map([...afterState].filter(([client, clock]) => clock > (beforeState.get(client) ?? 0))));

/**
 * What is known of the server. `stored`: what it has of the document. `inFile`: what
 * of it the file is known to have said: the rest may be kept beside the file, and
 * wait for Hocuspocus.
 */
type Known = { stored: Y.Snapshot; inFile: Y.Snapshot };

/** A save, and what the server said of it in the end. */
type Sent = {
  typed: Typed;
  transaction: contract.Transaction;
  /** All that the document had, and what of that the server was known to have, if anything was. The save brought the rest. */
  had: Y.Snapshot;
  over: Y.Snapshot | undefined;
  /** `RoomStore.#proofs` as it was sent. */
  proofs: number;
  answered: Promise<contract.Response>;
  answer?: contract.Response;
  /** Why this browser never sent it. */
  tooLarge?: string;
  /** Since when nothing that was sent has been accepted. */
  refusedSince?: number;
};

type Kept = { text: string; transaction: contract.Transaction; isAnswered: boolean };

/** What the server would not take. `why`: in words for whoever typed it, if there are any. */
export type Refusal = { since: number; why?: string };

/** One room's saving. See `Room.send`. */
export class RoomStore {
  constructor(readonly room: Room) {}

  /** What the server is known to have of the document. Nothing while it has yet to say, at first and whenever it may have been put back to a backup: it is asked then, whichever version is in this document. */
  #known: Known | undefined;
  /** What it had said that it has when that was last put in doubt. If it lacks any of this now, it was put back to a backup. */
  #hadSaid = Y.emptySnapshot;
  /** What was changed on this page, by whoever sits at it. */
  #own = Y.emptySnapshot;
  /** The last save, answered or not. */
  #last: Sent | undefined;
  /** What was last kept beside a file that is no text any more. */
  #kept: Kept | undefined;

  /** The newest version of the file that is known to be in this document. Until one is, that is the one the document began at. */
  #proof: contract.Version | undefined;
  /** How often somebody else than this page's own saves proved one. */
  #proofs = 0;
  /** The version the file is at, as this page last heard. */
  #at: contract.Version | undefined;
  /** The same, if it isn't known to be in this document. */
  #missing: contract.Version | undefined;
  /** What Hocuspocus says that this document has, before anybody said that the file is at that. */
  #included: contract.Version | undefined;
  /** Those of this page's own saves that it hasn't heard of yet. */
  readonly #unheard = new Set<contract.Transaction>();

  /** When the document last took in what neither the server nor this machine's copy may have; and what only that copy may. */
  #changedAt: number | undefined;
  #copiedAt: number | undefined;

  #looking: ReturnType<typeof setTimeout> | undefined;
  #looks = 0;
  /** Whether Hocuspocus had all of it at the last look, and was left to see to it. */
  #isLeftToIt = false;
  /** What this machine's copy brought, until the server has said what it has, if anybody had changed that document. */
  #copied: Y.Snapshot | undefined;
  #following: ReturnType<typeof setTimeout> | undefined;
  #asks = 0;

  // ── which version is in this document ──────────────────────────────────────

  /** The server has `update`, and nothing else of this document. The file is at `version` with it. */
  hasStored(update: Uint8Array, version: contract.Version): void {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    const has = Y.snapshot(doc);
    // As long as each answer brings something, the next question is as soon after.
    if (!hasAllOf(this.#stored, has)) this.#asks = 0;
    // The file says it no more, as far as anybody can tell, if the server doesn't have it.
    const inFile = this.#known !== undefined && hasAllOf(has, this.#known.inFile) ? this.#known.inFile : Y.emptySnapshot;
    this.#known = { stored: has, inFile };
    // What this computer alone had was typed here, as far as anybody can tell: on an earlier visit.
    if (this.#copied !== undefined && !hasAllOf(has, this.#copied)) this.#own = together(this.#own, this.#copied);
    this.#copied = undefined;
    this.#prove(version);
    const head = this.room.rooms.token(this.room.entry);
    // Written whole over the file, and not in its document yet; or this page has yet to hear of `version`.
    this.#missing = head === null || head === version ? undefined : head;
    this.#lookSoon();
    this.#follow();
  }

  /** Hocuspocus says that all it has sent to here includes `version`. That says nothing of any other. */
  include(version: contract.Version): void {
    if (version === this.#proof) return;
    if (version !== this.#missing) return void (this.#included = version);
    this.#prove(version);
    this.#missing = undefined;
    this.#follow();
  }

  #prove(version: contract.Version): void {
    if (version !== this.#proof) this.#proofs += 1;
    this.#proof = version;
    if (version !== this.room.rooms.token(this.room.entry)) return;
    this.#at = version;
    this.#heard.add(version);
  }

  /** Every version that this page heard the file was at. */
  get #heard(): Set<contract.Version> {
    return this.room.rooms.heardOf(this.room.entry);
  }

  /**
   * The file is at `version` now. `isAnew`: as the server says it of every file after
   * this page's connection to it was cut.
   *
   * THE SERVER MAY HAVE BEEN PUT BACK TO A BACKUP, and what it had said it has it has
   * no more. It has been if the file is again at what it was at before. It may have
   * been if the connection was cut and the file is at another version than before. So
   * it is asked, whoever says meanwhile that this version is in the document: that
   * may be true, and is no answer to what the server lacks.
   */
  hear(version: contract.Version, isAnew = false): void {
    const isOwn = this.#unheard.delete(version);
    const isElsewhere = version !== this.#at;
    const isPutBack = isElsewhere && this.#heard.has(version);
    this.#at = version;
    this.#heard.add(version);
    if (isElsewhere && (isPutBack || isAnew)) this.#countNothingAsStored();
    if (version !== this.#missing) {
      if (version === this.#included) this.#prove(version);
      // Unless something newer is proven already, of which this page has yet to hear.
      else if (isOwn && this.#proof !== undefined && this.#heard.has(this.#proof)) this.#proof = version;
      this.#missing = isOwn || version === this.#proof ? undefined : version;
    }
    this.#follow();
  }

  /** Until the server has said what it has: the page says that it is unsaved, and one that goes meanwhile leaves all of its document behind. */
  #countNothingAsStored(): void {
    this.#hadSaid = together(this.#hadSaid, this.#stored);
    this.#known = undefined;
    // Also of a file that was only opened here: what came from the server then may be nowhere else now.
    this.#changedAt ??= Date.now();
  }

  /**
   * As long as a version is missing, the server is asked for the document again and
   * again: that is how a page that can't reach Hocuspocus sees what others type, and
   * the version may be one written whole over the file, which only Hocuspocus can put
   * in, and nobody says when that is done. ONCE IN SOME SECONDS, HOWEVER MANY ARE
   * TYPING, since each answer is the whole document. If Hocuspocus is there, it says
   * that the version is in the document before the first question.
   */
  #follow(): void {
    if (!this.#isToAsk || this.room.isClosing) {
      clearTimeout(this.#following);
      this.#following = undefined;
      this.#asks = 0;
      return;
    }
    this.#following ??= setTimeout(() => {
      this.#following = undefined;
      if (!this.#isToAsk || this.room.isClosing) return;
      this.#asks += 1;
      void this.room.catchUp();
    }, this.#waitAfter(this.#asks));
  }

  get #isToAsk(): boolean {
    return this.#missing !== undefined || this.#known === undefined;
  }

  /** Longer each time. */
  #waitAfter(times: number): number {
    return Math.min(QUIET_MS * 2 ** times, LONGEST_ASK_MS) * (1 + Math.random());
  }

  // ── what is still to be saved ──────────────────────────────────────────────

  /** The document took something in, from anybody but the server. It was changed on this page if that is `local`. */
  noteChange(transaction: Y.Transaction): void {
    if (transaction.local) this.#own = together(this.#own, changedBy(transaction));
    this.#changedAt = Date.now();
    this.#looks = 0;
    this.#isLeftToIt = false;
    this.#lookSoon();
  }

  /** What the document took in so far was this machine's copy of it, which has that still. */
  noteCopy(): void {
    const { doc, document } = this.room;
    this.#copied = isAsItBegan(document!, doc) ? undefined : Y.snapshot(doc);
    this.#copiedAt = this.#changedAt;
    this.#changedAt = undefined;
  }

  /** For a room on its way out. */
  stopLooking(): void {
    clearTimeout(this.#looking);
    clearTimeout(this.#following);
  }

  #lookSoon(wait = this.#waitAfter(0)): void {
    clearTimeout(this.#looking);
    if (this.room.isClosing) return;
    this.#looking = setTimeout(() => this.look(), wait);
  }

  /**
   * See to it that the server has what this document has, and that the file says so:
   * what a page that died had typed and not saved, and what two people typed at
   * once. While Hocuspocus has all of it, that is Hocuspocus's to do, and the first
   * look leaves it to that. It may be gone before it has, though, or take the file to
   * say it since before the backend was put back to a backup. So this looks on until
   * the file says it, and from the second look sees to it here.
   *
   * WHO SAVES IS THE AUTHOR of what they save, and this may be somebody else's typing
   * alone. So nothing of that is saved here that the file may say already: while its
   * text isn't known, that is asked for, and only what was typed on this page is saved.
   * And nothing at all while the server has yet to say what it has: it looks once more then.
   */
  look(): void {
    const { room } = this;
    if (this.#known === undefined) return;
    if (this.#isInTheFile) this.#known.inFile = Y.snapshot(room.doc);
    if (!room.ready || room.replacement !== undefined || room.isClosing || room.rooms.readonly || !this.#isToBeSaved()) return;
    if (this.#isInTheFile === undefined) {
      room.rooms.workspace.warm(room.entry);
      if (!this.#hasOwnLeft) return this.#lookSoon(this.#waitAfter(this.#looks++));
    }
    // One that failed is sent again by itself (`writes.ts`).
    const isOnItsWay = room.rooms.workspace.unansweredSince(room.entry) !== undefined;
    const isLeftToIt = room.hasAll && !this.#isLeftToIt;
    this.#isLeftToIt = room.hasAll;
    if (!isLeftToIt && !isOnItsWay && room.isCaughtUp) this.send(this.#madeFor("typing"));
    this.#lookSoon(isLeftToIt ? WITH_THE_SERVICE_MS * (1 + Math.random()) : this.#waitAfter(this.#looks++));
  }

  get #stored(): Y.Snapshot {
    return this.#known?.stored ?? Y.emptySnapshot;
  }

  /** What the document has beyond `known`, if it has anything. */
  #beyond(known = this.#stored): Uint8Array | undefined {
    const update = Y.encodeStateAsUpdate(this.room.doc, Y.encodeStateVector(known.sv));
    return Y.snapshotContainsUpdate(known, update) ? undefined : update;
  }

  /** Whether the file says what is on screen. Undefined while its text isn't here. */
  get #isInTheFile(): boolean | undefined {
    const { rooms, entry, text } = this.room;
    const head = rooms.token(entry);
    const file = head === null ? undefined : rooms.workspace.cachedAt(entry, head);
    return file?.kind === "text" ? lineFeeds(file.text) === text.toString() : undefined;
  }

  /** Whether something that was typed on this page isn't known to be with the server, nor to have been in the file. */
  get #hasOwnLeft(): boolean {
    return !hasAllOf(this.#known === undefined ? Y.emptySnapshot : together(this.#known.stored, this.#known.inFile), this.#own);
  }

  /**
   * What a save that nobody asked for is made for. One with nothing of this person's own
   * in it, that the file may lack, is no typing of theirs, and not made because they
   * leave: it rescues what somebody else typed. `isWhole`: of a file that is something
   * else now all of the text is kept, so whatever was typed here counts.
   */
  #madeFor(origin: "typing" | "leaving", { isWhole = false } = {}): contract.StatedOrigin {
    // What this computer alone may have counts too, while the server hasn't said that it has it.
    if (isWhole && this.#copied !== undefined) return origin;
    const inFile = isWhole ? Y.emptySnapshot : (this.#known?.inFile ?? Y.emptySnapshot);
    return hasAllOf(inFile, this.#own) ? "rescue" : origin;
  }

  /** Whether Hocuspocus has all of it, and will give it to the server. Nobody tells it that the server was put back to a backup: what that had once it takes it to have still. */
  get #isInGoodHands(): boolean {
    return this.room.hasAll && this.#known !== undefined && hasAllOf(this.#known.stored, this.#hadSaid);
  }

  /**
   * Whether what is left here is this page's to save as it goes, with nobody to look
   * again: what was changed on it, and of what others typed only what is known not to be
   * in the file, and that Hocuspocus can't be counted on for.
   */
  get #isItsToLeave(): boolean {
    return this.#hasOwnLeft || (this.#isInTheFile === false && !this.#isInGoodHands);
  }

  /** The last save, if it was refused and nothing was typed since: sent once more, it would be refused once more. Not if it was for its id, since it is sent under another. */
  get #refused(): Sent | undefined {
    const last = this.#last;
    const isRefused = last?.tooLarge !== undefined || (last?.answer?.rejected === true && last.answer.reason !== ID_TAKEN);
    return isRefused && last!.typed.text === this.room.text.toString() ? last : undefined;
  }

  /** Whether a save would bring the server something, or the file. */
  #isToBeSaved(): boolean {
    if (this.#isInTheFile || this.#refused !== undefined) return false;
    const { answer, typed } = this.#last ?? {};
    // Kept beside the file, and typed on an older version than what is on screen now. On the same one it would be again.
    const isWorthAnother = answer?.rejected === false && answer.draft === true && typed!.since !== this.#proof;
    return isWorthAnother || this.#beyond() !== undefined;
  }

  /** Whether something is here that nobody else is known to have, and that no save is on its way with. `isInGoodHands`: Hocuspocus has it all. */
  #isLeft(isInGoodHands = this.room.hasAll): boolean {
    if (isInGoodHands || this.#isInTheFile) return false;
    const last = this.#last;
    const isOnItsWay = last !== undefined && last.answer === undefined && last.tooLarge === undefined;
    return this.#beyond(isOnItsWay ? together(this.#stored, last.had) : this.#stored) !== undefined;
  }

  /** What the server would not take of what is on screen. */
  refusal(): Refusal | undefined {
    const refused = this.room.replacement === undefined ? this.#refused : undefined;
    // Hocuspocus may have given it to the file all the same.
    if (refused === undefined || this.#isInTheFile) return undefined;
    return { since: refused.refusedSince!, why: refused.tooLarge };
  }

  /** Since when there has been something here that nobody else is known to have, and no save is on its way with. */
  unsavedSince(): number | undefined {
    return this.room.rooms.readonly ? undefined : (this.refusal()?.since ?? this.#leftSince());
  }

  /** The same, for somebody who may only read, and so can't have it saved. */
  notInFileSince(): number | undefined {
    return this.room.rooms.readonly ? this.#leftSince() : undefined;
  }

  #leftSince(): number | undefined {
    const since = this.#changedAt ?? this.#copiedAt;
    return since !== undefined && this.room.replacement === undefined && this.#isLeft() ? since : undefined;
  }

  // ── saving ─────────────────────────────────────────────────────────────────

  #typed(origin: contract.StatedOrigin): Typed {
    const { room } = this;
    const last = this.#last;
    // What is typed after a save is typed on that, until its answer says what became of it.
    const isOnLast = last !== undefined && last.answer === undefined && last.tooLarge === undefined && last.proofs === this.#proofs;
    return {
      text: room.text.toString(),
      document: room.document!,
      since: isOnLast ? last.transaction : (this.#proof ?? room.document!),
      update: this.#beyond() ?? NOTHING,
      origin,
    };
  }

  /** What `Room.send` does. */
  send(origin: contract.StatedOrigin = "typing"): Submission {
    const { room } = this;
    // One that is deleted takes a save as it is refused: its characters are in the file once that is back.
    if (room.replacement !== undefined && room.replacement.mime !== null) return this.#keepAsDraft(origin);
    const typed = this.#typed(origin);
    const refusedSince = this.#last?.refusedSince;
    const submission = room.rooms.workspace.save(room.entry, typed);
    const { transaction, answered } = submission;
    const sent: Sent = { typed, transaction, answered, had: Y.snapshot(room.doc), over: this.#known?.stored, proofs: this.#proofs, refusedSince };
    this.#last = sent;
    this.#unheard.add(transaction);
    const askedAt = Date.now();
    /** Taken note of here rather than by whoever awaits, who may not, and hears only of the first try. */
    void answered.then(
      (answer) => {
        sent.answer = answer;
        sent.refusedSince = answer.rejected ? (sent.refusedSince ?? askedAt) : undefined;
        this.#hearAnswer(sent, answer);
      },
      (reason) => {
        this.#unheard.delete(transaction);
        if (reason instanceof NotStored) Object.assign(sent, { tooLarge: reason.message, refusedSince: sent.refusedSince ?? askedAt });
        else if (this.#last === sent) this.#last = undefined;
        this.#lookSoon();
      },
    );
    return submission;
  }

  /** The version of that id, if there is one, is somebody else's. If it was heard of already, it was taken for this page's own save, and to be in the document. */
  #disown(version: contract.Version): void {
    this.#unheard.delete(version);
    if (this.#proof === version) this.#proof = undefined;
    if (this.#at === version) this.#missing = version;
    this.#lookSoon();
  }

  /** What the server says of a save in the end. */
  #hearAnswer(sent: Sent, answer: contract.Response): void {
    const { room } = this;
    if (answer.rejected) {
      if (answer.reason === ID_TAKEN) this.#disown(sent.transaction);
      return void room.catchUp();
    }
    // Not if it turned out since to lack what the save took it to have: then it lacks that still. One that took it to have nothing brought all of it.
    const isAllThere = sent.over === undefined || (this.#known !== undefined && hasAllOf(this.#known.stored, sent.over));
    // Kept beside, since the file is at something else than this page took it to be at. That is known, or Hocuspocus says it in a moment.
    const isExplained = !answer.draft || room.isLive || this.#missing !== undefined;
    if (isAllThere && isExplained) {
      // It may be an answer from before the server was put back to a backup: that is asked all the same.
      if (this.#known === undefined) void room.catchUp();
      const inFile = this.#known?.inFile ?? Y.emptySnapshot;
      this.#known = { stored: together(this.#stored, sent.had), inFile: answer.draft ? inFile : together(inFile, sent.had) };
    }
    if (!answer.draft) {
      // A version follows the one it was typed on. So if a newer one than that is proven by now, that is newer than this too.
      if (sent.proofs === this.#proofs) this.#proof = sent.transaction;
      if (!isAllThere) void room.catchUp();
    } else if (!isExplained) {
      // If the server went back to a backup, it lacks what this page counts as stored.
      this.#countNothingAsStored();
      void room.catchUp();
    }
    this.#lookSoon();
  }

  /** The room is being put down: nobody here will look again. */
  sendWhatIsLeft(): void {
    const { replacement, rooms } = this.room;
    if (replacement === undefined && !rooms.readonly && this.#changedAt !== undefined && this.#refused === undefined && this.#isLeft(this.#isInGoodHands) && this.#isItsToLeave) this.send(this.#madeFor("leaving"));
  }

  /**
   * The page is going, with something on screen that the server has not answered
   * for: it is sent once more in a request that outlives the page, and noted on
   * this machine for the next visit (`Workspace.rescue`). As the last save, if
   * nothing was typed since: the server takes that once, however often it arrives,
   * and it says what it was made for then.
   */
  rescue(): void {
    const { document, replacement, rooms, entry } = this.room;
    if (document === undefined || rooms.readonly) return;
    const text = this.room.text.toString();
    const last = this.#last;
    if (replacement?.mime === null) {
      if (last?.typed.text !== text) rooms.workspace.rescue(entry, this.#typed(this.#madeFor("leaving", { isWhole: true })));
      else if (last.answer === undefined) rooms.workspace.rescue(entry, last.typed, last.transaction);
      return;
    }
    if (replacement !== undefined) {
      const isKept = text === (this.#kept?.text ?? "");
      if (!isKept) rooms.workspace.rescueBeside(entry, text);
      else if (this.#kept?.isAnswered === false) rooms.workspace.rescueBeside(entry, text, this.#kept.transaction);
      return;
    }
    if (this.#changedAt === undefined || this.#refused !== undefined) return;
    if (last !== undefined && last.answer === undefined && last.typed.text === text) return rooms.workspace.rescue(entry, last.typed, last.transaction);
    // Also if Hocuspocus has it, which may be gone before it has stored it.
    if (!this.#isInTheFile && this.#isItsToLeave && this.#beyond() !== undefined) rooms.workspace.rescue(entry, this.#typed(this.#madeFor("leaving")));
  }

  // ── a file that is this room's text no more ────────────────────────────────

  /** What is typed can go nowhere but the file's history. */
  #keepAsDraft(origin: contract.StatedOrigin = "typing", text = this.room.text.toString()): Saving {
    const submission = this.room.rooms.workspace.keep(this.room.entry, text, undefined, origin);
    const kept: Kept = { text, transaction: submission.transaction, isAnswered: false };
    this.#kept = kept;
    void submission.answered.then(() => (kept.isAnswered = true), () => undefined);
    submission.settled.catch(() => undefined);
    return submission;
  }

  /** What was last kept, if that says what is on screen. For somebody who may only read, who keeps nothing: the last version that was here. */
  keptAs(): contract.Version | undefined {
    const { rooms, text } = this.room;
    if (rooms.readonly) return this.#proof;
    const says = text.toString();
    if (this.#kept?.text === says) return this.#kept.transaction;
    return this.#last?.typed.text === says && this.#last.tooLarge === undefined ? this.#last.transaction : undefined;
  }

  /**
   * The file has another document now, and says `file`. What this one says is
   * kept in its author's history if it is something else, WHATEVER THE SERVER HAD
   * OF IT BEFORE: that may be gone with the document, and nobody here can know.
   * Also if nobody typed there: the version it began at may be gone with a backup. They are
   * told of it if any of it is their typing.
   * Once is enough: a save that says it, refused because of the other document, is
   * in that history. Resolves once it is.
   */
  async keepUnless(file: string): Promise<void> {
    const { rooms, entry } = this.room;
    const text = this.room.text.toString();
    if (rooms.readonly || text === file) return;
    const origin = this.#madeFor("typing", { isWhole: true });
    if (origin !== "rescue") rooms.wentToHistory(entry);
    const last = this.#last?.typed.text === text && this.#last.tooLarge === undefined ? this.#last : undefined;
    const answer = last === undefined || last.answer ? last?.answer : await last.answered.catch(() => undefined);
    if (answer?.rejected !== true || answer.reason !== OTHER_DOCUMENT) await this.#keepAsDraft(origin, text).answered;
  }

  /** This machine has a copy of another document that the file had before, and that says `text`. Resolves once the server has it. */
  async keepFormer(text: string): Promise<void> {
    this.room.rooms.wentToHistory(this.room.entry);
    await this.#keepAsDraft("typing", text).answered;
  }

  /**
   * The file is no text any more (`mime`), or deleted: what this room was showing is
   * kept in its author's history, if it was showing any. Of a deleted one it is saved,
   * which the server refuses, and it keeps the text and the characters: they are in the
   * file if that is brought back.
   */
  keepWhatWasShowing(mime: string | null): void {
    if (this.room.rooms.readonly || !this.room.ready || this.room.text.length === 0) return;
    if (mime === null) this.send(this.#madeFor("typing", { isWhole: true })).settled.catch(() => undefined);
    else this.#keepAsDraft(this.#madeFor("typing", { isWhole: true }));
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { askWithNoEnd, unsavedThrough } from "./room.harness";
import type {
  beRefused,
  goAfterAFailedTry,
  bringBackADeletedFile,
  goBackAroundASave,
  goBackAsTheServiceSaysSo,
  goBackBeforeAWrite,
  keepWhatOthersTyped,
  lookOn,
  manyTypeAlone,
  openOnAnOldCopy,
  goBackToAnOwnSave,
  goBackUnderTheService,
  goBackToAnotherDocument,
  goBackToWhatNobodyHeardOf,
  goOnBeforeAnythingIsTyped,
  haveTheIdTaken,
  hearAlone,
  hearOfOwnSaves,
  hearOnASilentConnection,
  openUnsavedWords,
  outliveTheService,
  saveSoonAfter,
  typeInADeletedFile,
  typeInATabLeftBehind,
  typeAfterTheServiceSaidSo,
  typeMoreThanASaveCarries,
  typeOnTheNewestKnown,
  typeWhereSomethingIsMissing,
} from "./room-store.harness";

declare namespace RoomStore {
  /**
   * NO SAVE TAKES OUT OF THE FILE WHAT ITS PAGE WAS NEVER SENT, however soon after
   * somebody else's change it is made: before the page hears of that, or after, and
   * before or after the change is on screen.
   */
  export type SavedSoonAfterSomebodyElse = Table<
    typeof saveSoonAfter,
    [
      [args: ["a program", [0, 10, 25, 50, 75, 100, 150, 200, 240, 300, 500, 900]], expected: NothingUndone],
      [args: ["a classmate", [0, 10, 25, 50, 75, 100, 150, 200, 240, 300, 500, 900]], expected: NothingUndone],
    ]
  >;
  type NothingUndone = { undone: []; isAllThere: true; isEverywhere: true };

  /** A page that takes itself for connected, and is sent nothing, sees what others type all the same, and doesn't take it out. */
  export type OnASilentConnection = Table<
    typeof hearOnASilentConnection,
    [
      [args: [{}], expected: SeenAllTheSame],
      [args: [{ isToldOfAnother: true }], expected: SeenAllTheSame],
    ]
  >;
  type SeenAllTheSame = { isLive: true; shown: "a\ntheirs\n"; file: "a mine theirs"; isSaved: true };

  /** What is typed after a save is typed on that, before its answer too, but not once something newer is here. */
  export type TypedOnTheNewestKnown = Expect<
    Invoke<typeof typeOnTheNewestKnown, []>,
    "=",
    { twice: [true, true]; afterALateAnswer: [true, true] }
  >;

  /** Once the service says that a page has the newest version, what is typed there is a version at once, and the backend isn't asked. */
  export type AfterTheServiceSaidSo = Expect<
    Invoke<typeof typeAfterTheServiceSaidSo, []>,
    "=",
    { asked: 0; isVersion: true; file: "a mine theirs" }
  >;

  /** Somebody who can't reach the service sees each thing that is written soon after, the last as soon as the first. */
  export type Alone = Expect<Invoke<typeof hearAlone, []>, "=", { isSoon: true }>;

  /** Many at once cost the backend no more for each: a page asks again some seconds after it last did, and not at each save it hears of. */
  export type ManyAlone = Expect<Invoke<typeof manyTypeAlone, []>, "=", { isOften: false; isSoon: true; isEverywhere: true }>;

  /** To hear of one's own save is nothing to ask about, though it comes before the save's answer. */
  export type OfOwnSaves = Expect<Invoke<typeof hearOfOwnSaves, []>, "=", { asked: 0; isEverCatchingUp: false }>;

  /**
   * What the service had of a dead classmate's and could not store is saved by whoever
   * has the file open, also as they leave. They are its author, and it says that it
   * RESCUES what they didn't type, unless something in it is their own that wasn't in
   * the file.
   */
  export type OutlivesTheService = Table<
    typeof outliveTheService,
    [
      [args: [{}], expected: { file: "a\ntheirs\n"; madeFor: "rescue"; by: "me"; isSaved: true }],
      [args: [{ types: "before" }], expected: { file: "a\nmine\ntheirs\n"; madeFor: "rescue"; by: "me"; isSaved: true }],
      [args: [{ types: "too" }], expected: { file: "a\ntheirs\nmine\n"; madeFor: "typing"; by: "me"; isSaved: true }],
      [args: [{ leaves: true }], expected: { file: "a\ntheirs\n"; madeFor: "rescue"; by: "me"; isSaved: true }],
      [args: [{ types: "too"; leaves: true }], expected: { file: "a\ntheirs\nmine\n"; madeFor: "leaving"; by: "me"; isSaved: true }],
    ]
  >;

  /** A backend that is put back to one of this page's own saves is given what it lacks, though nobody types again, and though the page goes. */
  export type BackAtAnOwnSave = Table<
    typeof goBackToAnOwnSave,
    [
      [args: [{}], expected: { file: "a\none\ntwo\n"; toolbar: "Saved, not live"; madeFor: "typing" }],
      [args: [{ leaves: true }], expected: { file: "a\none\ntwo\n"; toolbar: undefined; madeFor: "typing" }],
      [args: [{ leaves: true; isUntold: true }], expected: { file: "a\none\ntwo\nthree\n"; toolbar: undefined; madeFor: "typing" }],
    ]
  >;
  /** Also while the service is there, which has all of it and doesn't know that the backend hasn't. */
  export type BackUnderTheService = Expect<
    Invoke<typeof goBackUnderTheService, []>,
    "=",
    { file: "a\none\ntwo\n"; toolbars: ["Synced", "Synced"] }
  >;
  /**
   * And if the service, started again, says what its document includes: before the
   * backend says where the file is as well as after, and also to a page that never
   * heard of the version it is at now. The page sees to it, and doesn't need the service.
   */
  export type BackAsTheServiceSaysSo = Table<
    typeof goBackAsTheServiceSaysSo,
    [
      [args: [{ isFirst: true; leaves: true }], expected: BroughtByThePage],
      [args: [{ isFirst: false; leaves: true }], expected: BroughtByThePage],
      [args: [{ isFirst: true; isNews: true; leaves: true }], expected: BroughtByThePage],
      [args: [{ isFirst: false; isNews: true; leaves: true }], expected: BroughtByThePage],
      [args: [{ isFirst: true }], expected: BroughtByThePage],
      [args: [{ isFirst: true; isNews: true }], expected: BroughtByThePage],
      [args: [{ isFirst: false; isNews: true }], expected: BroughtByThePage],
    ]
  >;
  /**
   * And if it is at a version that this page never heard of: a page that goes before the
   * backend has said what it has, or closes the file, leaves all of it behind, though the
   * service has it too. Also what others typed, if the file is known to lack it.
   */
  export type BackAtWhatNobodyHeardOf = Table<
    typeof goBackToWhatNobodyHeardOf,
    [
      [args: ["the page goes", 1_000, { types: true }], expected: { file: "a\none\ntwo\nmine\n"; madeFor: ["leaving"] }],
      [args: ["the page goes", 5_000, { types: true }], expected: { file: "a\none\ntwo\nmine\n"; madeFor: ["leaving"] }],
      [args: ["the file is closed", 1_000, { types: true }], expected: { file: "a\none\ntwo\nmine\n"; madeFor: ["leaving"] }],
      [args: ["the page goes", 1_000], expected: { file: "a\none\ntwo\n"; madeFor: ["rescue"] }],
      [args: ["the page goes", 5_000], expected: { file: "a\none\ntwo\n"; madeFor: ["rescue"] }],
      [args: ["the file is closed", 1_000], expected: { file: "a\none\ntwo\n"; madeFor: ["rescue"] }],
    ]
  >;
  type BroughtByThePage = { alone: "a\none\ntwo\n"; file: "a\none\ntwo\n" };
  /** Nor does a save that was on its way meanwhile, and is a version, bring back that the backend has what it lacks. */
  export type BackAroundASave = Expect<Invoke<typeof goBackAroundASave, []>, "=", { file: "a\none\nthree\n" }>;

  /**
   * A document that holds an update whose earlier characters are missing is no version
   * by the service: what is typed in it is saved by the page of whoever types. Once
   * what is missing is brought, the file has all of it.
   */
  export type WhereSomethingIsMissing = Expect<
    Invoke<typeof typeWhereSomethingIsMissing, []>,
    "=",
    { lacking: { file: "a\none\ntheirs\n"; toolbar: "Synced"; by: "classmate" }; undone: 0; lines: "a one theirs three two"; toolbar: "Synced" }
  >;
  /** A write that went with the backup is waited for by nobody: the service makes versions again. */
  export type BackBeforeAWrite = Expect<
    Invoke<typeof goBackBeforeAWrite, []>,
    "=",
    { file: "a\none\ntwo\n"; by: "nobody"; toolbar: "Synced" }
  >;

  /** A backup can take the document and every save with it. What was on screen is in the history then, once, as its author is told. */
  export type BackAtAnotherDocument = Table<
    typeof goBackToAnotherDocument,
    [
      [args: [{}], expected: { page: "a\n"; told: 1; history: ["a\nfrom the tutor\nall morning\n"] }],
      [args: [{ isPending: true }], expected: { page: "a\n"; told: 1; history: ["a\nfrom the tutor\nall morning\nand noon\n"] }],
    ]
  >;

  /** A save whose first try failed is over once a later one is answered: as the page goes there is nothing to ask for, and what else is on screen is saved. */
  export type AfterAFailedTry = Table<
    typeof goAfterAFailedTry,
    [
      [args: [{}], expected: { tries: 2; asked: 0; notes: 0; file: "a mine" }],
      [args: [{ isClosed: true }], expected: { tries: 2; asked: 1; notes: 0; file: "a mine theirs" }],
    ]
  >;

  /** What the server refuses is said to be not saved, on whichever try it says so, and is sent once. The next word is sent with it. */
  export type Refused = Table<
    typeof beRefused,
    [
      [args: ["the first try"], expected: { soon: "Not saved"; later: "Not saved"; times: 1; then: "Saved, not live" }],
      [args: ["the second try"], expected: { soon: "Not saved"; later: "Not saved"; times: 1; then: "Saved, not live" }],
      [args: ["access is gone"], expected: { soon: "Not saved"; later: "Not saved"; times: 1; then: "Not saved" }],
    ]
  >;

  /** Somebody else's write under the id of a save that waits is not that save: it is sent all the same, and again under an id of its own. */
  export type IdTaken = Table<
    typeof haveTheIdTaken,
    [
      [args: ["while it waits"], expected: { answers: ["that id is already in use", "stored under another id"]; isReadRight: true; toolbar: "Saved, not live"; isAllThere: true }],
      [args: ["as it connects"], expected: { answers: ["that id is already in use", "stored under another id"]; isReadRight: true; toolbar: "Saved, not live"; isAllThere: true }],
    ]
  >;

  /** What the server would refuse for its size is not queued, and the page says why. */
  export type MoreThanASaveCarries = Expect<
    Invoke<typeof typeMoreThanASaveCarries, []>,
    "=",
    { toolbar: "Not saved"; why: "One save can carry about 12 MB that the server doesn't have yet."; sent: 0 }
  >;

  /** What this machine alone has is not said to be saved, whoever looks at it. Saved, it is their typing, from an earlier visit. */
  export type WordsOfThisMachine = Table<
    typeof openUnsavedWords,
    [
      [args: [{}], expected: { screen: "a\nnever saved\n"; toolbar: "Not saved yet"; then: "Synced"; file: "a\nnever saved\n"; madeFor: "typing" }],
      [args: [{ readonly: true }], expected: { screen: "a\nnever saved\n"; toolbar: "Not all in the file"; then: "Not all in the file"; file: "a\n"; madeFor: undefined }],
    ]
  >;

  /**
   * NOBODY IS THE AUTHOR OF WHAT THEY ONLY LOOKED AT: a page saves for others only what
   * it knows the file to lack, and only where the service can't be counted on to give it
   * to the file. That is so also once their own words are with the server, though these
   * were kept beside the file.
   */
  export type LookingOn = Table<
    typeof lookOn,
    [
      [args: ["a fetch fails"], expected: { by: ["classmate"]; kept: 0 }],
      [args: ["the page goes"], expected: { by: ["classmate"]; kept: 0 }],
      [args: ["their own is saved, and the page goes"], expected: { by: ["looks on", "classmate"]; kept: 0 }],
      [args: ["their own is kept beside, and the page goes"], expected: { by: ["classmate"]; kept: 1 }],
      [args: ["the file is closed"], expected: { by: ["classmate"]; kept: 0 }],
    ]
  >;

  /** What a page keeps of a file that is something else now is its person's typing only if they typed there, and only then are they told that it is in the history. */
  export type KeptOfOthers = Table<
    typeof keepWhatOthersTyped,
    [
      [args: ["another document"], expected: { madeFor: ["rescue"]; told: 0 }],
      [args: ["bytes"], expected: { madeFor: ["rescue"]; told: 0 }],
      [args: ["deleted"], expected: { madeFor: ["rescue"]; told: 0 }],
      [args: ["another document", { types: true }], expected: { madeFor: ["typing"]; told: 1 }],
      [args: ["bytes", { types: true }], expected: { madeFor: ["typing"]; told: 0 }],
      [args: ["deleted", { types: true }], expected: { madeFor: ["typing"]; told: 0 }],
    ]
  >;

  /** A page opens the document that the server says the file has, whatever this machine has a copy of. What that copy has and the file doesn't goes to its author's history. */
  export type OnAnOldCopy = Table<
    typeof openOnAnOldCopy,
    [
      [args: [{}], expected: { file: "a at once later theirs"; isEverywhere: true; history: []; told: 0 }],
      [args: [{ isUnsaved: true }], expected: { file: "a at once later theirs"; isEverywhere: true; history: ["a\nnever saved\n"]; told: 1 }],
    ]
  >;

  /** Nobody is told that their typing is in the history who typed nothing: a room that turns out to be of the wrong document as soon as it shows it. What it showed is kept all the same, as nobody's typing. */
  export type OverBeforeAnythingIsTyped = Table<
    typeof goOnBeforeAnythingIsTyped,
    [
      [args: [{}], expected: { page: "changed\ntheirs\n"; told: 0; history: ["a\n"] }],
      [args: [{ isShown: false }], expected: { page: "changed\ntheirs\n"; told: 0; history: [] }],
      [args: [{ isUnsaved: true }], expected: { page: "changed\ntheirs\n"; told: 1; history: ["a\nnever saved\n"] }],
    ]
  >;

  /** Nor is what a second tab typed in the old document lost, though another tab of this computer has gone on in the new one long before. It is in the history once. */
  export type LeftBehind = Expect<Invoke<typeof typeInATabLeftBehind, []>, "=", { file: "a\n"; history: ["a\nnever saved\n"] }>;

  /** What was typed before a file was deleted and not saved, and after, is in it once it is brought back, whether or not the service was there. */
  export type BroughtBack = Table<
    typeof bringBackADeletedFile,
    [
      [args: [{ isAway: false }], expected: { toolbar: "Synced"; file: "a\nbefore\nsince\n"; page: "a\nbefore\nsince\n" }],
      [args: [{ isAway: true }], expected: { toolbar: "Saved, not live"; file: "a\nbefore\nsince\n"; page: "a\nbefore\nsince\n" }],
    ]
  >;

  /** The last words typed in a deleted file are in its history like the rest of them, though the page goes at once. */
  export type LastWordsInADeletedFile = Table<
    typeof typeInADeletedFile,
    [
      [args: [{}], expected: { isDeleted: true; history: ["a\n", "a\ntyped after\n"]; notes: 0 }],
      [args: [{ isLost: true }], expected: { isDeleted: true; history: ["a\n", "a\ntyped after\n"]; notes: 0 }],
      [args: [{ isSaved: true }], expected: { isDeleted: true; history: ["a\n", "a\ntyped after\n"]; notes: 0 }],
    ]
  >;

  /**
   * What is typed is unsaved until the backend has it, whoever's save that was,
   * or the service, which gives it to the backend. Refused, it still is, though
   * the service has it, until the file says it.
   */
  export type Unsaved = [
    Expect<Invoke<typeof unsavedThrough, [["type", "save"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "wait"]]>, "=", [true, true, true]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "a classmate saves it"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "the service is back"]]>, "=", [true, false]>,
    Expect<Invoke<typeof unsavedThrough, [["type", "be refused", "the service is back", "wait a minute"]]>, "=", [true, true, true, false]>,
  ];

  /**
   * What never gets into the file is no reason to go on asking the backend: for
   * as long as the page is open, it asks at most a few times a minute.
   */
  export type AskedWithNoEnd = Table<
    typeof askWithNoEnd,
    [
      [args: [{}], expected: { isOften: false }],
      [args: [{ readonly: true }], expected: { isOften: false }],
    ]
  >;
}
