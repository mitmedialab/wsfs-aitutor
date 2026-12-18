/**
 * TYPING THAT WAS GOING ON IN AN ITEM WHILE IT WAS MOVED, carried into the
 * item where it went -- by the one who moved it. For any model that moves an
 * item of a list by writing it again elsewhere: a deck's cards
 * (`JsonDocument`), a notebook's cells (`NotebookText`).
 *
 * Moving an item rewrites it: its text is deleted where it was and written
 * again where it goes, from the value the mover could see. A keystroke made
 * in it somewhere else at the same moment goes into the old copy, between
 * characters the move deletes, so once both have arrived it is in the text
 * OUTSIDE any item, a stray, and settling takes strays out. The typing was
 * simply gone (the loss soaks counted ~2% of what was typed at five people
 * as lost this way).
 *
 * The mover alone can tell exactly which typing that was: any character
 * between two characters of the old copy that is not one of them is one it
 * had not seen when it moved -- anything it had seen, its move deleted. So
 * the mover, and nobody else, puts it back: it reads the old copy with the
 * typing in it, and has the model make the same change to the item where it
 * is now (`Carrier.carry`), then takes the strays out. One client writing it
 * means it is never written twice. Typing that changed the item's structure
 * rather than its text (a brace) is left for settling, as before.
 *
 * Typing arrives a keystroke at a time, so what was carried is remembered,
 * and each new keystroke is made on the old copy with the earlier ones in it.
 *
 * What the typing went into must still be the mover's own copy: when two
 * people moved one item at once, each holds the same old copy, and only the
 * one whose copy survived settling writes into it -- which is known only
 * once settling has taken the other copy out, so until then the typing waits,
 * and is carried after this client's own settling.
 *
 * WHAT IT CANNOT CARRY: the typist's DELETIONS. Yjs puts an insertion after
 * any deleted text before it, so typing over a selection ("nucleus" replaced
 * by "\"nucleus\"") leaves the same insertion as typing after it; the
 * difference is only in what was deleted, and the mover had deleted the
 * whole old copy already, so it never learns which of those characters the
 * typist did. The insertions are carried, the deletions are not: a word typed
 * over reads twice, a backspaced letter comes back. Nothing typed is lost.
 */
import * as Y from "yjs";

import type { Edit } from "./compile";
import { project, type Node, type Projection, type Span } from "./parse";

/** How long a client watches an item it moved for typing that was going on in it, in ms. */
const WATCH_MS = 20_000;

/** What a model knows about its own items, for carrying typing into one. */
export type Carrier<Place, FoundItem extends { node: Node }> = {
  /**
   * The item now, in `projection` (of the text as it reads without the
   * strays): the one copy there is, or `wait` when there are two (or none)
   * -- somebody else moved it too, and settling has yet to keep one.
   */
  find: (projection: Projection, place: Place) => FoundItem | "wait";
  /**
   * Edits, in offsets of `projection`'s text, making in the item `target`
   * the change the typing made to the old copy: from `before` (the old copy
   * with what was carried already) to `after` (with the new typing too).
   * None when it changed nothing a person types.
   */
  carry: (before: Projection, after: Projection, projection: Projection, target: FoundItem) => Edit[];
};

/**
 * An item this client moved: where to find it, its old copy's characters (by
 * Yjs id, in `runs`) and text; the typing found in it and carried over
 * already; and typing found in it that had nowhere to go yet. Typing by Yjs
 * id, to the character -- which, deleted, Yjs forgets.
 */
export type MovedItem<Place> = {
  place: Place;
  old: string;
  /** The old copy's characters: each client's, in runs of consecutive ids, sorted by clock. */
  runs: Map<number, Run[]>;
  carriedTyping: Map<string, string>;
  waitingTyping: Map<string, string>;
  when: number;
};

/** `length` characters of one client's, from `clock`, at `at` in the old copy. */
type Run = { clock: number; length: number; at: number };

type Stray = { at: number; char: string; key: string; offset?: number; carried: boolean };

/**
 * Carries typing into items this client moved (see the top of this file).
 * A model calls `remember` before it moves an item and `watch` after;
 * `destroy` when it goes.
 */
export class Moves<Place, FoundItem extends { node: Node }> {
  /** Its own writes: not anybody's typing. */
  readonly origin = { rescue: true };
  #moves: MovedItem<Place>[] = [];

  constructor(
    readonly text: Y.Text,
    readonly carrier: Carrier<Place, FoundItem>,
    readonly options: {
      /** The origin of the model's own settling, after which waiting typing is tried again. */
      settlerOrigin: () => unknown;
      onWrite?: () => void;
    },
  ) {
    text.observe(this.#observe);
  }

  destroy() {
    this.text.unobserve(this.#observe);
  }

  /** The item at `span`, about to be moved: what carrying typing into it needs. Undefined when it cannot be read as characters. */
  remember(place: Place, span: Span): MovedItem<Place> | undefined {
    const stop = span.offset + span.length;
    const runs = new Map<number, Run[]>();
    let charCount = 0;
    let offset = 0;
    for (let item = (this.text as unknown as { _start: Y.Item | null })._start; item !== null && offset < stop; item = item.right) {
      if (item.deleted || !item.countable) continue;
      const [from, to] = [Math.max(offset, span.offset), Math.min(offset + item.length, stop)];
      if (from < to) {
        const client = runs.get(item.id.client) ?? runs.set(item.id.client, []).get(item.id.client)!;
        client.push({ clock: item.id.clock + from - offset, length: to - from, at: from - span.offset });
        charCount += to - from;
      }
      offset += item.length;
    }
    const old = this.text.toString().slice(span.offset, stop);
    if (charCount !== old.length) return undefined;
    for (const client of runs.values()) client.sort((a, b) => a.clock - b.clock);
    return { place, old, runs, carriedTyping: new Map(), waitingTyping: new Map(), when: Date.now() };
  }

  /** The move happened: watch for typing that went into the old copy. */
  watch(one: MovedItem<Place>) {
    this.#moves = [...this.#moves.filter((move) => Date.now() - move.when < WATCH_MS), one].slice(-50);
  }

  /** Who wrote the character at `offset`. */
  #writerAt(offset: number): number | undefined {
    let at = offset;
    for (let item = (this.text as unknown as { _start: Y.Item | null })._start; item !== null; item = item.right) {
      if (item.deleted || !item.countable) continue;
      if (at < item.length) return item.id.client;
      at -= item.length;
    }
    return undefined;
  }

  /**
   * Somebody else's change: whether it brought typing into an item this
   * client moved, and if so, carry it over. Or this client's own settling,
   * when there is typing waiting.
   */
  #observe = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (this.#moves.length === 0) return;
    if (transaction.local && (transaction.origin !== this.options.settlerOrigin() || !this.#moves.some((one) => one.waitingTyping.size > 0))) return;
    const now = Date.now();
    this.#moves = this.#moves.filter((one) => now - one.when < WATCH_MS);
    const doc = this.text.doc as Y.Doc;
    /** New in this change: a stray removed in the same change it arrived in was never seen standing, so it counts. */
    const isNew = (client: number, clock: number) =>
      clock >= (transaction.beforeState.get(client) ?? 0) && clock < (transaction.afterState.get(client) ?? 0);
    let hasRescued = false;
    for (const one of this.#moves) {
      const strays = this.#strays(one, isNew);
      if (!strays.some((stray) => !stray.carried)) continue;
      // What was carried over already, and that with the new typing too.
      const before = project(applyStrays(one.old, strays.filter((stray) => stray.carried)), "json");
      const after = project(applyStrays(one.old, strays), "json");
      if (before.problems.length > 0 || after.problems.length > 0) continue;
      /**
       * Where the item is now, found in the text as it reads once the strays
       * are out. Standing outside any item, a stray (a `\"` between two
       * items) can break the list for the parse, and the copy with it.
       */
      const out = strays.flatMap((stray) => (!stray.carried && stray.offset !== undefined ? [stray.offset] : [])).sort((a, b) => a - b);
      const live = this.text.toString();
      let text = "";
      let from = 0;
      for (const at of out) {
        text += live.slice(from, at);
        from = at + 1;
      }
      text += live.slice(from);
      /** An offset in `text` as an offset in the text as it is, strays and all. */
      const inLive = (offset: number) => {
        let at = offset;
        for (const stray of out) if (stray <= at) at++;
        return at;
      };
      const projection = project(text, "json");
      const target = this.carrier.find(projection, one.place);
      if (target === "wait") {
        // Nowhere to put it yet: kept, to be carried once there is one copy.
        for (const stray of strays) if (!stray.carried) one.waitingTyping.set(stray.key, stray.char);
        continue;
      }
      // Somebody else's copy stayed: theirs to carry it into.
      if (this.#writerAt(inLive(target.node.offset)) !== doc.clientID) {
        one.waitingTyping.clear();
        continue;
      }
      const edits = this.carrier.carry(before, after, projection, target);
      if (edits.length === 0) continue;
      for (const stray of strays)
        if (!stray.carried) {
          one.carriedTyping.set(stray.key, stray.char);
          one.waitingTyping.delete(stray.key);
        }
      // The strays out first, last first; then the edits, which are offsets in the text without them.
      doc.transact(() => {
        for (const at of [...out].reverse()) this.text.delete(at, 1);
        for (const edit of [...edits].sort((a, b) => b.offset - a.offset)) {
          if (edit.length) this.text.delete(edit.offset, edit.length);
          if (edit.content) this.text.insert(edit.offset, edit.content);
        }
      }, this.origin);
      hasRescued = true;
    }
    if (hasRescued) this.options.onWrite?.();
  };

  /**
   * The strays: characters between the old copy's first and last that are
   * not the old copy's -- the ones carried over already, and the ones new now.
   *
   * Read an item at a time where an item is wholly the old copy's, or wholly
   * before it: an item can be a whole cell's image, and this runs on every
   * change heard while a move is watched. Character by character only where
   * the old copy and other characters meet.
   */
  #strays(one: MovedItem<Place>, isNew: (client: number, clock: number) => boolean): Stray[] {
    const strays: Stray[] = [];
    const size = one.old.length;
    let foundCount = 0;
    let next = 0;
    let offset = 0;
    for (let item = (this.text as unknown as { _start: Y.Item | null })._start; item !== null && foundCount < size; item = item.right) {
      const { client, clock } = item.id;
      const runs = one.runs.get(client);
      const whole = runs && runAt(runs, clock);
      if (whole !== undefined && clock + item.length <= whole.clock + whole.length) {
        // All the old copy's.
        foundCount += item.length;
        next = whole.at + clock + item.length - whole.clock;
      } else if (foundCount > 0 || (runs !== undefined && touches(runs, clock, item.length))) {
        const str = (item.content as { str?: string }).str;
        const keyed = one.carriedTyping.size > 0 || one.waitingTyping.size > 0;
        for (let n = 0; n < item.length; n++) {
          const run = runs && runAt(runs, clock + n);
          if (run !== undefined) {
            foundCount++;
            next = run.at + clock + n - run.clock + 1;
            continue;
          }
          if (foundCount === 0) continue;
          const key = keyed ? `${client}:${clock + n}` : undefined;
          const carriedChar = key === undefined ? undefined : one.carriedTyping.get(key);
          const waitingChar = key === undefined ? undefined : one.waitingTyping.get(key);
          if (carriedChar !== undefined) strays.push({ at: next, char: carriedChar, key: key!, carried: true });
          else if (waitingChar !== undefined || (str !== undefined && (!item.deleted || isNew(client, clock + n))))
            strays.push({ at: next, char: waitingChar ?? str![n], key: key ?? `${client}:${clock + n}`, offset: item.deleted ? undefined : offset + n, carried: false });
        }
      }
      if (!item.deleted && item.countable) offset += item.length;
    }
    // Only those before the old copy's last character are inside it.
    while (strays.length > 0 && foundCount === size && strays[strays.length - 1].at === size) strays.pop();
    return strays;
  }
}

/** The run holding `clock`, of one client's runs sorted by clock. */
const runAt = (runs: Run[], clock: number): Run | undefined => {
  let [low, high] = [0, runs.length - 1];
  while (low <= high) {
    const middle = (low + high) >> 1;
    const run = runs[middle];
    if (clock < run.clock) high = middle - 1;
    else if (clock >= run.clock + run.length) low = middle + 1;
    else return run;
  }
  return undefined;
};

/** Whether any of one client's runs holds a clock in `[clock, clock + length)`. */
const touches = (runs: Run[], clock: number, length: number) =>
  runs.some((run) => run.clock < clock + length && clock < run.clock + run.length);

/** The old copy as it would read with these strays' typing in it. */
const applyStrays = (old: string, strays: Stray[]) => {
  let out = "";
  let last = 0;
  for (const stray of strays) {
    out += old.slice(last, stray.at) + stray.char;
    last = stray.at;
  }
  return out + old.slice(last);
};
