/**
 * What crossed: insertions that reached this copy of a text from somebody who
 * had not heard what had been done just there. Settling takes something out
 * only after that has happened.
 *
 * THE TEXT ITSELF CAN'T SAY. A property that somebody added to an object while
 * somebody else removed the object, and a line that one person typed above an
 * old one before deleting the old one, look the same: an insertion with
 * nothing but deleted characters around it. Yjs keeps no word of who deleted
 * something or when. A copy that was open knows one thing for certain, since
 * Yjs puts an insertion between two characters that were next to each other
 * for whoever typed it. When one arrives and
 *
 * - the character it was typed in front of is already gone here, or
 * - something that was already here lies between it and one of the two,
 *
 * then its author had not heard of that. Edits made in turn never look so,
 * whoever makes them, so nothing of theirs is taken out.
 *
 * ONE COPY IS ENOUGH. The author's own copy hears of the removal second and
 * can't tell. The copy that removed can, and what it deletes reaches the others
 * as any change does. If it was closed before the insertion arrived, nobody
 * knows, and what was typed stays.
 *
 * TWO REMOVALS SIDE BY SIDE leave nothing that crossed, since nobody typed
 * anything: two people who each remove a card, or move the same one, leave a
 * comma too many or the card twice (`DECK.EveryPair`, `NotebookText.EveryPair`).
 * Only those two things are put right on weaker evidence, that several people
 * have just changed the text (`Judge.betweenItems`).
 *
 * A TEXT AS IT WAS FOUND may hold what two people left with nobody there to
 * settle it, or one person's line that they left half-written. Only two values
 * typed into one gap are certain to be the first (`conflictsIn`), so those are
 * settled until somebody changes the text (`settlement.LeftBroken`), and nothing
 * else is (`settlement.LeftHalfWritten`).
 *
 * FOR A MINUTE. What a crossing left can come to light with a later edit, also
 * in a text that reads by now. Were it forgotten as soon as the text reads, five
 * people at once would lose bonds and letters (`MoleculeFile.Soak`, `DECK.Loss`).
 */
import type * as Y from "yjs";

import { isDeletedAt, structAt, type ID, type Item } from "./shared";

/** Where an item is, besides: what only this reads of it. */
type Placed = Item & { left: Placed | null; right: Placed | null; parent: unknown };

/** How long after a change what it left may still come to light, in ms. */
const A_WHILE = 60_000;

export class Crossings {
  #isAsFound = true;
  #lastCrossedAt = -Infinity;
  #lastWrittenAt = -Infinity;
  #lastHeardAt = -Infinity;
  /** The ids, `client:clock`, of the first characters of insertions that crossed. */
  readonly #crossed = new Set<string>();
  /** What was deleted, by the client that had typed it: what an undo brings back. */
  readonly #removed = new Map<number, { clock: number; text: string }[]>();
  readonly #observe = (_event: unknown, transaction: Y.Transaction) => this.#note(transaction);

  /** `settling`: the origins of what this copy writes to settle the text. */
  constructor(
    readonly text: Y.Text,
    readonly settling: readonly unknown[] = [],
  ) {
    text.observe(this.#observe);
  }

  destroy() {
    this.text.unobserve(this.#observe);
  }

  /** Whether anything crossed that may not be settled yet. */
  get any(): boolean {
    return this.#crossed.size > 0;
  }

  /** Whether nobody has changed the text since this copy was opened, and it hasn't been settled. */
  get isAsFound(): boolean {
    return this.#isAsFound;
  }

  /** Whether there is any reason to look for something to settle. */
  get isOpen(): boolean {
    return this.any || this.isAsFound || this.areSeveral;
  }

  /** Whether this person and somebody else have both changed the text just now. */
  get areSeveral(): boolean {
    return Date.now() - Math.min(this.#lastWrittenAt, this.#lastHeardAt) < A_WHILE;
  }

  /** Whether any of an item's characters came with an insertion that crossed. */
  has({ id, length }: Item): boolean {
    if (this.#crossed.size === 0) return false;
    for (let clock = id.clock; clock < id.clock + length; clock += 1) if (this.#crossed.has(`${id.client}:${clock}`)) return true;
    return false;
  }

  /**
   * The text reads, and there is nothing in it to settle: what crossed a while
   * ago is forgotten.
   */
  noteSettled() {
    this.#isAsFound = false;
    if (Date.now() - this.#lastCrossedAt > A_WHILE) this.#crossed.clear();
  }

  get #clients() {
    return (this.text.doc!.store as unknown as { clients: Map<number, Placed[]> }).clients;
  }

  #note({ local, origin, beforeState, deleteSet }: Y.Transaction) {
    if (this.settling.includes(origin)) return this.#noteRemoved(deleteSet);
    this.#isAsFound = false;
    if (local) this.#lastWrittenAt = Date.now();
    else {
      this.#lastHeardAt = Date.now();
      const isKnown = ({ client, clock }: ID) => clock < (beforeState.get(client) ?? 0);
      const isJustGone = ({ client, clock }: ID) =>
        (deleteSet.clients.get(client) ?? []).some((one) => clock >= one.clock && clock < one.clock + one.len);
      for (const [client, structs] of this.#clients)
        for (const item of this.#itemsIn(client, beforeState.get(client) ?? 0, endOf(structs.at(-1)!)))
          if (this.#hasCrossed(item, isKnown, isJustGone)) {
            this.#crossed.add(`${client}:${item.id.clock}`);
            this.#lastCrossedAt = Date.now();
          }
    }
    this.#noteRemoved(deleteSet);
  }

  #noteRemoved(deleteSet: Y.Transaction["deleteSet"]) {
    // What they said is still there: Yjs collects it once everybody has been told.
    for (const [client, ranges] of deleteSet.clients)
      for (const { clock, len } of ranges)
        for (const { id, content } of this.#itemsIn(client, clock, clock + len)) {
          if (content?.str === undefined) continue;
          if (!this.#removed.has(client)) this.#removed.set(client, []);
          this.#removed.get(client)!.push({ clock: id.clock, text: content.str });
        }
  }

  #hasCrossed(item: Placed, isKnown: (id: ID) => boolean, isJustGone: (id: ID) => boolean): boolean {
    const { origin, rightOrigin } = item;
    if (rightOrigin === undefined || item.parent !== this.text) return false;
    for (let next = item.right; next !== null && !holds(next, rightOrigin); next = next.right) if (isKnown(next.id)) return true;
    for (let last = item.left; last !== null && !holds(last, origin); last = last.left) if (isKnown(last.id)) return true;
    return (
      rightOrigin !== null &&
      isKnown(rightOrigin) &&
      isDeletedAt(this.text, rightOrigin) &&
      !isJustGone(rightOrigin) &&
      !this.#isUndo(item.content?.str, rightOrigin)
    );
  }

  /**
   * An undo puts what was removed back in front of where it was, whatever its
   * author had heard (`DECK.InTurn`).
   */
  #isUndo(text: string | undefined, { client, clock }: ID): boolean {
    if (text === undefined) return false;
    let was = "";
    while (was.length < text.length) {
      const at = clock + was.length;
      const removed = this.#removed.get(client)?.find((one) => at >= one.clock && at < one.clock + one.text.length);
      if (removed === undefined) break;
      was += removed.text.slice(at - removed.clock);
    }
    if (was !== "") return was.startsWith(text);
    // It was gone before this copy was opened. An undo is as long as it.
    const struct = structAt(this.text, { client, clock });
    return struct?.id.clock === clock && struct.length === text.length;
  }

  /** The structs with one client's characters from clock `from` to clock `to`. */
  *#itemsIn(client: number, from: number, to: number): Generator<Placed> {
    for (let clock = from; clock < to; ) {
      const struct = structAt(this.text, { client, clock }) as Placed | undefined;
      if (struct === undefined) return;
      yield struct;
      clock = endOf(struct);
    }
  }
}

const endOf = ({ id, length }: Item) => id.clock + length;
const holds = (item: Item, id: ID | null) => id !== null && item.id.client === id.client && id.clock >= item.id.clock && id.clock < endOf(item);

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterEdits, rememberedAfter } from "./crossings.harness";

declare namespace Crossings {
  export type AfterEdits = Table<
    typeof afterEdits,
    [
      [args: [how: "typed there having heard"], expected: { crossed: [false, false]; areSeveral: true }],
      /** the copy that removed it knows, and the typist's can't */
      [args: [how: "typed there not having heard"], expected: { crossed: [true, false]; areSeveral: true }],
      [args: [how: "typed in one place"], expected: { crossed: [true, true]; areSeveral: true }],
      /** an undo is typed in front of what it brings back, which is gone */
      [args: [how: "taken back"], expected: { crossed: [false, false]; areSeveral: false }],
      /** nothing was typed */
      [args: [how: "each removed a word"], expected: { crossed: [false, false]; areSeveral: true }],
    ]
  >;

  export type RememberedAfter = Table<typeof rememberedAfter, [[args: [seconds: 5], expected: true], [args: [seconds: 61], expected: false]]>;
}
