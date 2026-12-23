/**
 * What a person types into a file before its room has opened.
 *
 * An editor is on screen as soon as the file's text is, and its room opens
 * after: a second later as a rule, and when the collaboration service comes
 * back if it is away. Everything typed until then is a change to the text the
 * editor opened on (`base`) and in no shared document, so it is kept here,
 * once per store, and put into the room as typing when there is one.
 *
 * KEPT IN TWO PLACES, for two different losses. A note on this computer's
 * disk (`Workspace.setAside`) is what the next page puts back by itself if
 * this one dies. A draft on the server is what is left if the computer does,
 * and it is what the file's history shows of the time in between.
 *
 * NEVER WRITTEN AS THE FILE'S TEXT WHILE THE EDITOR IS OPEN: the server
 * would carry it into the room, and this editor would put it in again. When
 * the editor goes, nothing will, and then it is (`store`, `rescue`).
 */
import type * as Y from "yjs";

import type { contract, Workspace } from "../wsfs";
import { carryIn, merge } from "./room-text";
import type { HeldWrite } from "./room-types";

type Wiring = Pick<
  Workspace,
  "setAside" | "takeBack" | "keep" | "clearDrafts" | "writeShared" | "rescue" | "read" | "readCached"
>;

/** One open file's typing, from its editor opening to its room doing so. */
export class EarlyTyping {
  /** What the editor said before anybody typed in it. */
  base: string;

  /** The last text kept and the draft it went into, so that asking twice makes one. */
  #kept: { text: string; draft: HeldWrite } | undefined;
  #drafts: contract.Transaction[] = [];
  /** Going into the room, so a note made now would be put in a second time. */
  #isLanding = false;

  constructor(
    readonly workspace: Wiring,
    readonly entry: string,
    base: string,
    /** What the editor says now. */
    readonly read: () => string,
  ) {
    this.base = base;
  }

  /** Keep what has been typed so far. Answers as a room that may not write its file does. */
  keep(): HeldWrite {
    const why = "the room is not open yet";
    const text = this.read();
    if (this.#kept?.text === text) return this.#kept.draft;
    if (text === this.base) return { held: true, why, draft: null, settled: null };
    if (!this.#isLanding) this.workspace.setAside(this.entry, text, this.base);
    const draft = this.#draft(text);
    this.#kept = {
      text,
      draft: { held: true, why, draft: draft?.transaction ?? null, settled: draft?.settled ?? null },
    };
    return this.#kept.draft;
  }

  /** Undefined for a file the workspace cannot write: one just deleted, say. */
  #draft(text: string) {
    try {
      const submission = this.workspace.keep(this.entry, text);
      this.#drafts.push(submission.transaction);
      return submission;
    } catch {
      return undefined;
    }
  }

  /**
   * Put what was typed into the room's text, once.
   *
   * THE NOTE GOES FIRST. A page that died with both a note and a room that
   * had the typing would leave it to be put in again by the next one. Dying
   * between the two leaves it in the draft.
   *
   * `isTyped` is asked, and the editor read, after that wait: a person goes
   * on typing through it, and `bind` must follow with nothing in between.
   */
  async carryInto(text: Y.Text, isTyped: () => boolean, bind: () => void): Promise<void> {
    this.#isLanding = true;
    if (this.#kept !== undefined) await this.workspace.takeBack(this.entry);
    if (isTyped()) carryIn(text, this.base, this.read());
    bind();
  }

  /** The file has the typing: its drafts are no longer the only copy. */
  async clearDrafts(): Promise<void> {
    const drafts = this.#drafts;
    this.#drafts = [];
    if (drafts.length > 0) await this.workspace.clearDrafts(drafts);
  }

  /**
   * Write what was typed into the file, because its editor is closing and
   * nothing else will. On top of what the file says NOW: somebody may have
   * written it since this editor opened, and their work is not this person's
   * to take out. `path` is undefined once the file is gone: there is nothing
   * to write, and what was typed is in its drafts.
   */
  store(path: string | undefined): void {
    const ours = this.read();
    if (path === undefined || ours === this.base) return;
    const write = (theirs: string) => {
      const next = theirs === this.base ? ours : merge(this.base, ours, theirs);
      void this.workspace.writeShared(this.entry, next).settled.then(
        ({ rejected }) => (rejected ? undefined : this.clearDrafts()),
      ).catch(() => undefined);
      void this.workspace.takeBack(this.entry);
    };
    const textIn = (payload: Awaited<ReturnType<Workspace["read"]>>) =>
      payload?.kind === "text" ? payload.text : undefined;
    const known = textIn(this.workspace.readCached(path));
    if (known !== undefined) return write(known);
    void this.workspace.read(path).then(
      (payload) => write(textIn(payload) ?? this.base),
      // Nobody can say what the file holds. It goes as typed, and waits in the outbox.
      () => write(this.base),
    );
  }

  /** The same as the page goes, when there is no time to ask anybody anything. */
  rescue(): void {
    const text = this.read();
    if (text !== this.base) this.workspace.rescue(this.entry, text, { base: this.base });
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `early-typing.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  closeTheTab,
  dieAndComeBack,
  openLate,
  typeWhileSomebodyWrites,
} from "./early-typing.harness";

declare namespace EarlyTyping {
  /**
   * A room that opens a minute after the typing began has it once, along with
   * what was typed in the very moment it opened, and nothing is left behind
   * to be put in again: no note, and no draft that says it is the only copy.
   */
  export type LateRoom = Expect<
    Invoke<typeof openLate, []>,
    "=",
    { room: "a = 1\nb = 2\nc = 3\n"; notesLeft: 0; drafts: 2; cleared: 2 }
  >;

  /** What somebody else wrote while there was no room is still there, once, and so is the typing. */
  export type SomebodyElseWrote = Expect<
    Invoke<typeof typeWhileSomebodyWrites, []>,
    "=",
    "# theirs\na = 1\nb = 2\n"
  >;

  /** A page killed with no room open: the next one puts the typing into the file by itself. */
  export type PageDied = Expect<
    Invoke<typeof dieAndComeBack, []>,
    "=",
    { replayedEntries: ["MAIN"]; file: "a = 1\nb = 2\n"; notesLeft: 0 }
  >;

  /** Closing the tab writes the file, on top of what it says by then, and leaves no note. */
  export type TabClosed = Expect<
    Invoke<typeof closeTheTab, []>,
    "=",
    { file: "# theirs\na = 1\nb = 2\n"; notesLeft: 0 }
  >;
}
