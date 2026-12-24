/**
 * LOSS ACCOUNTING for the soaks: of everything people typed, what is still
 * there at the end -- and for what is not, WHY.
 *
 * A soak that ends with every client on one valid file can still have thrown
 * away somebody's typing on the way: a last-resort repair writes a list back
 * from its last clean reading, and a keystroke made since then is gone. Valid
 * and convergent says nothing about that. This does.
 *
 * Every letter a soak types is a character used once in the whole session
 * (`fresh`), so at the end each is either in the file or not. One that is not
 * was deleted -- the ledger watches each client's own transactions and notes
 * who deleted which, doing what (`cause`). Then each missing character is
 * one of:
 *
 *   intended    somebody who could see it erased it, or removed its item
 *   withItem    its item is gone, and somebody removed it: typed into
 *               something somebody else removed at the same moment --
 *               removing beats changing, by design
 *   vanished    its item is gone, and NOBODY removed it
 *   moved       typed into an item while somebody else moved it, without
 *               having seen the typing -- what was typed into the old place
 *               goes, by design
 *   repaired    deleted by a last-resort repair, its item still there
 *   settled     deleted by settling, its item still there
 *   other       deleted by anything else
 *
 * `vanished` and the last three are LOSS: typing gone without anybody having
 * seen it, or its item, and chosen to remove it. `vanished` was once counted
 * as `withItem`: for as long as it was, settling took whole cells and cards
 * that somebody had only just added beside a removal, and every soak passed.
 *
 * Moving an item rewrites it -- its text is deleted and written again -- so
 * a character counts as kept if the same character is in the final file,
 * whatever Yjs item holds it. A character in the final file more than once
 * is counted as `doubled`.
 */
import * as Y from "yjs";

export type Cause = "type" | "erase" | "remove" | "move" | "settle" | "repair" | "tutor" | "raw" | "other";

type TypedChar = {
  container: string | null;
  /** The Yjs id of the character once it is in a document, and of every copy a move wrote of it. */
  client?: number;
  clock?: number;
  copies: { client: number; clock: number }[];
  deletions: { cause: Cause; person: number }[];
};

export type Account = {
  typed: number;
  kept: number;
  doubled: number;
  intended: number;
  withItem: number;
  vanished: number;
  moved: number;
  repaired: number;
  settled: number;
  other: number;
  /** Lost characters, their item and who deleted them doing what -- for looking at. */
  examples: string[];
};

/** The first of a run of characters nobody types otherwise: CJK ideographs. */
const FIRST = 0x4e00;
const LAST = 0x9fff;

export class Ledger {
  cause: Cause = "other";
  #typedChars = new Map<string, TypedChar>();
  #next = FIRST;
  /** Moves and removals of each item: by whom, and what they had seen when they did it. */
  #destructions = new Map<string, { kind: "move" | "remove"; seenState: Map<number, number> }[]>();

  /** A character not used before in this session, to be typed into `container`. */
  fresh(container: string | null): string {
    if (this.#next > LAST) throw new Error("ledger: out of characters");
    const char = String.fromCharCode(this.#next++);
    this.#typedChars.set(char, { container, deletions: [], copies: [] });
    return char;
  }

  /** `text` with every ASCII letter made fresh: quotes, Enter and the rest stay, so escaping is still exercised. */
  freshen(text: string, container: string | null): string {
    return [...text].map((char) => (/[a-z]/i.test(char) ? this.fresh(container) : char)).join("");
  }

  /** Note what `person`'s own transactions on `text` add and delete. Give the doc `gc: false`, so deleted content can be read. */
  watch(text: Y.Text, person: number) {
    text.observe((event, transaction) => {
      if (!transaction.local) return;
      // A text event's `changes` leaves `added` and `deleted` empty: walk the items, as `YEvent.changes` does.
      for (let item = (text as unknown as { _start: Y.Item | null })._start; item !== null; item = item.right) {
        const added = event.adds(item);
        const deleted = event.deletes(item);
        if (!added && !deleted) continue;
        const chars = item.content.getContent() as string[];
        chars.forEach((char, n) => {
          const typedChar = this.#typedChars.get(char);
          if (!typedChar) return;
          const client = item!.id.client;
          const clock = item!.id.clock + n;
          if (added) {
            if (typedChar.client === undefined) {
              typedChar.client = client;
              typedChar.clock = clock;
            } else typedChar.copies.push({ client, clock });
          }
          if (deleted) {
            const mine = (typedChar.client === client && typedChar.clock === clock) || typedChar.copies.some((one) => one.client === client && one.clock === clock);
            if (mine) typedChar.deletions.push({ cause: this.cause, person });
          }
        });
      }
    });
  }

  /** Somebody moved or removed `container`, having seen this much of everybody's typing (a state vector). */
  recordDestruction(container: string, kind: "move" | "remove", vector: Uint8Array) {
    const seenState = Y.decodeStateVector(vector);
    this.#destructions.set(container, [...(this.#destructions.get(container) ?? []), { kind, seenState }]);
  }

  /** Whether `typedChar` was done without the person destroying its item having seen it. */
  #unseenBy(typedChar: TypedChar, kind: "move" | "remove") {
    if (typedChar.container === null || typedChar.client === undefined) return false;
    return (this.#destructions.get(typedChar.container) ?? []).some(
      (one) => one.kind === kind && (one.seenState.get(typedChar.client!) ?? 0) <= typedChar.clock!,
    );
  }

  /** What became of everything typed, given the final text and which items are in it. */
  account(final: string, alive: (container: string) => boolean): Account {
    const counts = new Map<string, number>();
    for (const char of final) if (this.#typedChars.has(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
    const result: Account = { typed: 0, kept: 0, doubled: 0, intended: 0, withItem: 0, vanished: 0, moved: 0, repaired: 0, settled: 0, other: 0, examples: [] };
    for (const [char, typedChar] of this.#typedChars) {
      // Made but never typed (the act could not be done): not counted.
      if (typedChar.client === undefined) continue;
      result.typed++;
      const count = counts.get(char) ?? 0;
      if (count > 0) {
        result.kept++;
        if (count > 1) {
          result.doubled++;
          if (result.examples.length < 8) result.examples.push(`${char} in ${typedChar.container}: in the file ${count} times`);
        }
        continue;
      }
      const by = (cause: Cause) => typedChar.deletions.some((one) => one.cause === cause);
      const kind = by("erase") || by("remove")
        ? "intended"
        : typedChar.container !== null && !alive(typedChar.container)
          ? this.#destructions.get(typedChar.container)?.some((one) => one.kind === "remove")
            ? "withItem"
            : "vanished"
          : this.#unseenBy(typedChar, "move")
            ? "moved"
            : by("repair")
              ? "repaired"
              : by("settle")
                ? "settled"
                : "other";
      result[kind]++;
      if (kind !== "intended" && kind !== "withItem" && result.examples.length < 8)
        result.examples.push(
          `${char} in ${typedChar.container}: ${typedChar.deletions.map((one) => `${one.cause} by ${one.person}`).join(", ") || "deleted by nobody watched"}`,
        );
    }
    return result;
  }
}

/** The sum of several sessions' accounts. */
export const total = (accounts: Account[]): Account => {
  const sum: Account = { typed: 0, kept: 0, doubled: 0, intended: 0, withItem: 0, vanished: 0, moved: 0, repaired: 0, settled: 0, other: 0, examples: [] };
  for (const one of accounts) {
    for (const key of ["typed", "kept", "doubled", "intended", "withItem", "vanished", "moved", "repaired", "settled", "other"] as const) sum[key] += one[key];
    sum.examples.push(...one.examples.slice(0, Math.max(0, 12 - sum.examples.length)));
  }
  return sum;
};

/** Characters lost: gone without anybody choosing it. */
export const countLost = (account: Account) => account.vanished + account.repaired + account.settled + account.other;
