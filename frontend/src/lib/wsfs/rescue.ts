/**
 * Work a page was still holding when it went, and what the next session does
 * with it. Two notes are left on this machine: one as the page goes, beside
 * the one unacknowledged write made then (`Workspace.rescue`, `stash.ts`), and
 * one on the typing timer for text no room holds yet (`Workspace.setAside`,
 * `aside.ts`), which a page that is killed leaves too. Both are acted on once
 * the next session has its first snapshot (`Workspace.recover`).
 *
 * `connect` (`workspace.ts`) lends these its state as `Wiring` and hands
 * them out on the `Workspace` it returns.
 */
import * as aside from "./aside";
import type { Content, Payload } from "./content";
import type { Id, SubmittedRequest, Transaction } from "./contract";
import type * as effective from "./effective";
import { mint, session } from "./identity";
import { offset } from "./minted";
import type { Mutations } from "./mutations";
import { forget, stash, listStashed, STALE_MS, type StashedNote } from "./stash";
import type { Transport } from "./transport";
import type { Queue } from "./outbox";
import type { Options, Recovery, Workspace } from "./types";

/** What rescue and recovery read and write through, lent by `connect`. */
export type Wiring = {
  workspace: Id;
  /** See `Options.keptUnder`. */
  keptUnder: Id;
  transport: Transport;
  content: Content;
  /** What an entry said at a version, a write still queued here included. */
  readAt: Workspace["at"];
  /** What this client shows at the moment of asking: confirmed, with queued work laid over. */
  view: () => effective.View;
  queue: Pick<Queue, "makingOn" | "madeOn">;
  /** The version a write that skips the pump should follow: `Pump.toFollow`. */
  toFollow: Mutations["flight"]["toFollow"];
  /** What this page wrote last and has not heard back about: `Mutations.unheard`. */
  unheard: Mutations["unheard"];
  /** See `Options.merge`. */
  merge: Options["merge"];
};

const textIn = (payload: Payload | undefined) => (payload?.kind === "text" ? payload.text : undefined);

/**
 * One note per page and file, the newest. A page that closed properly left two
 * about text no room held: its last timer's and the one it left as it went.
 */
const newestOfEach = (notes: StashedNote[]): StashedNote[] => {
  const newest = new Map<string, StashedNote>();
  for (const note of notes) {
    const key = `${note.entry}:${note.session ?? ""}`;
    if ((newest.get(key)?.at ?? -1) < (note.at ?? 0)) newest.set(key, note);
  }
  return [...newest.values()];
};

/**
 * What a browser takes in a request that outlives its page, all of them
 * together, is 64KB, and it refuses one that is larger outright. A larger file
 * is sent the ordinary way, which may still get out before the page is gone.
 */
const fitsKeepalive = (text: string) => new TextEncoder().encode(JSON.stringify(text)).length < 60_000;

/** How often one note is merged again because somebody stored the file meanwhile. */
const MERGES = 5;

/**
 * What became of one note. `refused` is one the server kept in the file's
 * history instead; `contested` one it was not given, and `later` one it could
 * not be asked about: those two stay on this machine.
 */
type Fate = "replayed" | "landed" | "refused" | "contested" | "dropped" | "later";

/** The last attempt as a page goes, and the notes it leaves acted on. */
export const rescueAndRecovery = (
  wiring: Wiring,
): Pick<Workspace, "rescue" | "setAside" | "takeBack" | "recover"> => {
  const { workspace, keptUnder, transport, content, readAt, view, queue, toFollow, unheard, merge } = wiring;

  /**
   * `text` as the file should have it: with `base` known, the typing alone,
   * on top of what the file says now. Undefined where that cannot be told.
   */
  const onTopOf = (theirs: string | undefined, text: string, base: string | undefined) => {
    if (base === undefined) return text;
    if (theirs === undefined) return undefined;
    return theirs === base ? text : merge?.(base, text, theirs);
  };

  type Rescue = Pick<StashedNote, "entry" | "basis" | "text" | "transaction">;
  const sendRescue = (one: Rescue, { shared = false, ...options }: { shared?: boolean; keepalive?: boolean } = {}) =>
    transport.submit(
      workspace,
      {
        op: "write",
        transaction: one.transaction!,
        id: one.entry,
        content_version: one.basis,
        content: { type: "text", content: one.text },
        draft: false,
        shared,
        offset: offset(),
      } as SubmittedRequest,
      options,
    );

  /** What a file says at a version, where that is known. */
  type Stored = { version: Transaction; text: string | undefined };
  /** What was put back just now, by file: the stream may not have brought it yet, and a second page's note goes on top. */
  const putBack = new Map<Id, Stored>();
  const readStored = async (entry: Id, version: Transaction): Promise<Stored> => ({
    version,
    text: textIn(await readAt(entry, version).catch(() => undefined)),
  });

  /**
   * The typing in `note`, written on top of what the file says.
   *
   * NOT THROUGH THE PUMP, which has a write follow whatever version the file is
   * at as it leaves. Text that was merged into one version would then say that
   * what a classmate stored since had been taken out, and the server would take
   * it out of the file's room as well. Sent as what it is, it is refused, and
   * merged again. See `connect.recover.WhileAClassmateStores`.
   */
  const putOnTop = async (note: StashedNote, stored: Stored): Promise<Fate> => {
    let isInHistory = note.transaction !== undefined;
    for (let merges = 0; merges < MERGES; merges += 1) {
      const text = onTopOf(stored.text, note.text, note.base);
      if (text === undefined) break;
      if (text === stored.text) return "landed";
      const transaction = mint();
      const answer = await sendRescue({ entry: note.entry, basis: stored.version, text, transaction }).catch(() => undefined);
      if (answer === undefined) return "later";
      if (!answer.rejected) {
        putBack.set(note.entry, { version: transaction, text });
        return "replayed";
      }
      isInHistory = true;
      // With no `base` nobody can tell what was typed from what was there.
      if (answer.version == null || note.base === undefined) break;
      stored = await readStored(note.entry, answer.version);
    }
    /**
     * KEPT, NOT APPLIED. Something else is on top of this file, and writing
     * the note over it would be this session taking away work it never saw.
     */
    return isInHistory ? "refused" : "contested";
  };

  const actOn = async (note: StashedNote): Promise<Fate> => {
    const metadata = view().get(note.entry);

    /**
     * Gone, or too old to act on without being asked.
     *
     * Two weeks is not a judgment about how long work matters; it is how long
     * a note that nobody ever came back for should be allowed to sit in a
     * store this small before it is somebody else's problem.
     */
    if (metadata?.content_version == null || Date.now() - (note.at ?? 0) > STALE_MS) return "dropped";

    /**
     * NOBODY HAS WRITTEN SINCE. Then the difference between the note and the
     * file is this person's own last few seconds of typing, and nothing else
     * -- which is exactly what makes replaying it safe.
     */
    const isUntouched = metadata.content_version === note.basis;
    if (isUntouched && note.base === undefined && note.transaction === undefined)
      return putOnTop(note, { version: note.basis, text: undefined });

    /**
     * Somebody has. Usually that somebody is the rescue write this note was
     * taken beside, which landed after all -- so the file already says what
     * the note says, and the note has done its job by being unnecessary.
     * Asked of the CONTENT rather than the version, because the version
     * moving is what both cases look like.
     */
    const stored = putBack.get(note.entry) ?? (await readStored(note.entry, metadata.content_version));
    if (stored.text === note.text) return "landed";

    /**
     * It may have landed and been written over since. The server remembers
     * every transaction it was given, so sending the same one again says which
     * -- and applies it, if it never arrived and nobody has written.
     */
    if (note.transaction !== undefined) {
      const answer = await sendRescue(note).catch(() => undefined);
      if (answer === undefined) return "later";
      if (!answer.rejected) return isUntouched ? "replayed" : "landed";
    }

    /** Typing no room held: added to whatever the file says now. */
    if (note.base !== undefined) return putOnTop(note, stored);
    return note.transaction === undefined ? "contested" : "refused";
  };

  return {
    rescue: (entry, text, { base, inRoom = false } = {}) => {
      const metadata = view().get(entry);
      // Nothing to follow means nothing the server would accept, and there is
      // no time here to go and find out what it should have been. (A file whose
      // create is not answered has no version but the one it shows.)
      if (metadata?.content_version == null) return;
      const making = queue.makingOn(entry, metadata.content_version);
      const version = toFollow(making) ?? metadata.content_version;
      if (inRoom) {
        /**
         * The last write may say the same already, and its own request, if it
         * was made at all, goes with the page. The server records a
         * transaction once however often it arrives, so that one is sent.
         */
        const last = unheard(entry);
        const isLast = last?.text === text;
        if (!isLast && textIn(content.peek({ ...metadata, content_version: version })) === text) return;
        // An older version put back a moment ago: the room does not have it yet, and has nothing the file did not.
        if (last?.shared === false && textIn(content.peek(metadata)) === text) return;
        const one = isLast
          ? { entry, text, basis: toFollow(queue.madeOn(last.transaction) ?? making) ?? version, transaction: last.transaction }
          : { entry, text, basis: version, transaction: mint() };
        void sendRescue(one, { shared: true, keepalive: fitsKeepalive(text) }).catch(() => undefined);
        return;
      }
      const theirs =
        base === undefined ? undefined : textIn(content.peek({ ...metadata, content_version: making.after ?? making.version }));
      const next = onTopOf(theirs, text, base);
      const note: StashedNote = {
        entry,
        basis: version,
        text: next ?? text,
        at: Date.now(),
        session,
        // What `text` is now a change to, for a session that has to merge it again.
        ...(base === undefined ? {} : { base: next === undefined ? base : theirs }),
        ...(next === undefined ? {} : { transaction: mint() }),
      };
      /**
       * THE NOTE FIRST, THE REQUEST SECOND, and the order is the point.
       *
       * `stash` is synchronous, so it has finished by the time the next line
       * runs; the request may never be made at all -- no network, a server
       * that is down, a browser that decided this page had had enough. Doing
       * the certain thing before the uncertain one is what makes the text
       * survive the cases `keepalive` cannot reach.
       */
      stash(keptUnder, note);
      if (next !== undefined) void sendRescue(note, { keepalive: fitsKeepalive(note.text) }).catch(() => undefined);
    },

    setAside: (entry, text, base) => {
      const version = view().get(entry)?.content_version;
      if (version == null) return;
      void aside.setAside(keptUnder, { entry, basis: version, text, base, at: Date.now() });
    },

    takeBack: (entry) => aside.takeBack(keptUnder, entry),

    recover: async () => {
      const answer: Recovery = { replayedEntries: [], landedEntries: [], contestedNotes: [] };
      const notes = [...listStashed(keptUnder), ...(await aside.listAside(keptUnder))];
      for (const note of newestOfEach(notes)) {
        const fate = await actOn(note);
        if (fate === "later") continue;
        const inHistory = fate === "refused";
        if (inHistory || fate === "contested")
          answer.contestedNotes.push({ entry: note.entry, text: note.text, inHistory });
        if (fate === "contested") continue;
        // `stash.ts` has room for one note a file, and it may be another page's by now.
        if (listStashed(keptUnder).some(({ entry, session }) => entry === note.entry && session === note.session))
          forget(keptUnder, note.entry);
        if (note.session !== undefined) void aside.takeBack(keptUnder, note.entry, note.session);
        if (fate === "replayed") answer.replayedEntries.push(note.entry);
        if (fate === "landed") answer.landedEntries.push(note.entry);
      }
      return answer;
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`, and
// `suede.nests/README.md`). Erased like every other type: nothing here reaches
// a build, or a plain-Node import of `workspace.ts` (`e2e/clients/run.mts`).
// Each goes through a whole client, from `connect`: see `workspace.harness.ts`.
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { leaveAfterTheirs, leaveOverASaveOnItsWay } from "./own-saves.harness";
import type {
  recoverNotes,
  recoverOneOfTwo,
  recoverWhileAClassmateStores,
  recoverTypingNoRoomHeld,
  recoverWhatLandedLongAgo,
  rescueAsThePageGoes,
  rescueJustAfterARestore,
  rescueTypingNoRoomHeld,
  rescueNothing,
  rescueOffline,
  rescueWhatTheRoomHolds,
} from "./workspace.harness";

declare namespace connect.rescue {
  /**
   * THE NOTE FIRST, THE REQUEST SECOND. The note is already in storage when
   * the request is asked for, because the request may never be made at all
   * and the note is the half that cannot fail. And the request is made before
   * anything yields -- a page being torn down does not run a continuation --
   * as a keepalive write against the token the file was showing.
   */
  export type NoteFirst = Expect<
    Invoke<typeof rescueAsThePageGoes, []>,
    "=",
    {
      notesWhenAsked: 1;
      beforeYielding: 1;
      keepalive: true;
      request: { op: "write"; id: "MAIN"; against: "V-1"; text: "the last few seconds"; draft: false };
      note: { entry: "MAIN"; basis: "V-1"; text: "the last few seconds" };
    }
  >;

  /** The last save, sent again after a classmate's landed, still says that it was made before theirs. */
  export type AfterTheirs = Expect<
    Invoke<typeof leaveAfterTheirs, []>,
    "=",
    { file: "start\ntheirs\n"; refused: ["start\nmine\n"] }
  >;

  /** Typing that no room holds goes on top of a save still on its way, not in place of it. */
  export type OverASaveOnItsWay = Expect<
    Invoke<typeof leaveOverASaveOnItsWay, []>,
    "=",
    "title\nfirst\nsecond\n"
  >;

  /**
   * A version just put back is not undone by the page going: the room does
   * not have it yet, and what the room says would be written over it. Unless
   * somebody typed there since, which is kept.
   */
  export type JustAfterARestore = Table<
    typeof rescueJustAfterARestore,
    [
      [args: [isTyped: false], expected: { sentBefore: ["as it was"]; sentAsItGoes: [] }],
      [args: [isTyped: true], expected: { sentBefore: ["as it was"]; sentAsItGoes: ["server's MAIN, and more"] }],
    ]
  >;

  /**
   * Nothing to follow is nothing the server would accept: a folder has no
   * content token and an unknown entry has no token at all, and there is no
   * time here to find out what it should have been.
   */
  export type NothingToFollow = Expect<Invoke<typeof rescueNothing, []>, "=", { requests: 0; notes: 0 }>;

  /**
   * Typing no room held goes on top of what the file says NOW. Sent as it
   * stood, it would take away what somebody else wrote since the person opened
   * the file. Where what the file says is not in hand, only the note is left.
   */
  export type TypingNoRoomHeld = Expect<
    Invoke<typeof rescueTypingNoRoomHeld, []>,
    "=",
    { sent: "# theirs\na = 1\nb = 2\n"; unknown: { requests: 0; note: "typed blind" } }
  >;

  /**
   * Text the file's room holds is written as the room's own, so the server
   * carries nothing back into the room, and leaves no note. It follows the
   * write on its way, not one behind it that the server has not heard of.
   *
   * Where a write already made says the same, that one is sent again as it
   * is, whether or not it has reached the queue: its own request goes with
   * the page. Once the server has answered it, nothing is sent. One too large
   * to outlive the page is sent the ordinary way rather than refused by the
   * browser.
   */
  export type WhatTheRoomHolds = Expect<
    Invoke<typeof rescueWhatTheRoomHolds, []>,
    "=",
    {
      alone: { text: "typed last"; shared: true; keepalive: true; against: "V-1" };
      behindOthers: { text: "typed last"; shared: true; keepalive: true; against: "what is on its way" };
      alreadyGoing: { again: "typed last"; shared: true; keepalive: true; against: "V-1" };
      notQueuedYet: { again: "typed last"; shared: true; keepalive: true; against: "V-1" };
      alreadyAnswered: "nothing sent";
      tooLarge: false;
      notes: 0;
    }
  >;

  /**
   * With no network the request fails, and it fails quietly -- a page going
   * away has nobody to tell -- and the note is what the next session finds.
   */
  export type Offline = Expect<
    Invoke<typeof rescueOffline, []>,
    "=",
    { hasThrown: false; notes: ["typed on a train"] }
  >;
}

declare namespace connect.recover {
  /**
   * Every kind of note, and what the next session does with it.
   *
   * Replayed only where nobody has written since -- then the difference is
   * this person's own last seconds, and putting it back takes nothing away.
   * Where the file moved on to exactly the note's text, the rescue write
   * landed after all and the note was only a spare. Where it moved on to
   * something else, or the server cannot say what it holds, the note is
   * CONTESTED and kept to be offered: writing it would take away work this
   * session never saw. An entry that is gone, and a note two weeks old
   * (even one nobody has written over), are dropped.
   */
  export type EveryKind = Expect<
    Invoke<typeof recoverNotes, []>,
    "=",
    {
      replayedEntries: ["MAIN"];
      landedEntries: ["SAME"];
      contestedNotes: [
        { entry: "THEIRS"; text: "mine"; inHistory: false },
        { entry: "BROKEN"; text: "unreadable"; inHistory: false },
      ];
      requests: [{ id: "MAIN"; against: "V-1"; text: "typed last"; draft: false }];
      notesLeft: ["THEIRS", "BROKEN"];
    }
  >;

  /**
   * TYPING NO ROOM HELD, from pages that are gone: put in as typing, on top of
   * whatever the file says now. Where nobody has written it is the note as it
   * is; where somebody has, both are kept. A page that closed properly left
   * two notes about one file, and only the later one is acted on; two pages
   * that died with the same file open left one each, and both are. A tab still
   * open keeps its own.
   */
  export type TypingNoRoomHeld = Expect<
    Invoke<typeof recoverTypingNoRoomHeld, []>,
    "=",
    {
      replayedEntries: ["TWICE", "MAIN", "MAIN", "THEIRS"];
      contestedNotes: [];
      written: { MAIN: "a = 1\nz = 0\nb = 2\n"; THEIRS: "# theirs\na = 1\nb = 2\n"; TWICE: "a = 1\nb = 2\nc = 3\n" };
      notesLeft: [];
    }
  >;

  /**
   * What was merged says which version it was merged into. Sent as if it
   * followed whatever a classmate stored in that moment, it took their line
   * out of the file, and the server took it out of the room besides, as
   * something a program had done.
   */
  export type WhileAClassmateStores = Expect<
    Invoke<typeof recoverWhileAClassmateStores, []>,
    "=",
    { replayedEntries: ["MAIN"]; contestedNotes: []; file: "one\ntwo\nthree\na = 1\nmine\n"; notesLeft: 0 }
  >;

  /** Acting on one page's note leaves another's about the same file where it is, for when the server can be asked. */
  export type OneOfTwo = Expect<
    Invoke<typeof recoverOneOfTwo, []>,
    "=",
    { replayedEntries: ["MAIN"]; notesLeft: ["a\nin the closed tab\n"] }
  >;

  /**
   * A write made as a page went, that landed and was then written over -- by
   * the same person, on another machine, say -- is not work that could not be
   * restored. The server is asked by the write's own id, and says it had it.
   */
  export type LandedLongAgo = Expect<
    Invoke<typeof recoverWhatLandedLongAgo, []>,
    "=",
    { landedEntries: ["MAIN"]; contestedNotes: []; sameTransaction: true; notesLeft: [] }
  >;

  /**
   * One it had to refuse, since the file had moved on, is in the file's
   * history from then on. That is where the person is sent, and once: the note
   * has nothing the server does not.
   */
  export type RefusedIsInHistory = Expect<
    Invoke<typeof recoverWhatLandedLongAgo, [isRefused: true]>,
    "=",
    {
      landedEntries: [];
      contestedNotes: [{ entry: "MAIN"; text: "typed last"; inHistory: true }];
      sameTransaction: true;
      notesLeft: [];
    }
  >;
}
