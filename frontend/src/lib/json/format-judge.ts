/**
 * How a format's text is settled when people change it at once: the shared
 * rules (`settle.ts`'s `documentJudge`) with the format's own `Policy`, and
 * what a format's keyed lists add to them -- two people each adding an item
 * in one place keep both, and what is left in a list is repaired
 * (`list-repairs.ts`). Every client with the document open settles by it
 * (`JsonDocument`, in `document.ts`).
 */
import type * as Y from "yjs";

import { project, type Span } from "./parse";
import { documentJudge, overlaps, within, type DocumentJudge, type Judge } from "./settle";
import { nodeAt } from "./paths";
import { isBalanced, laterCopies, listDebris, strayCommas } from "./list-repairs";
import { spareWhole, wholeObjectsIn } from "./whole-objects";
import type { Format } from "./document";

/** Whether `raw` is an object, whole. */
const parses = (raw: string) => {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
};

/** The format's judge: the shared rules with its policy, and its own lists kept to one of each id. */
export const formatJudge = (text: string, format: Pick<Format<unknown>, "policy" | "keyedLists">, sharedText?: Y.Text): DocumentJudge => {
  const projection = project(text, "json");
  const judge = documentJudge(projection, format.policy);
  const clean = projection.root !== undefined && projection.problems.length === 0;
  /**
   * Never a stray whose brackets do not balance. A track moved, and the one
   * beside it removed, leaves the moved copy looking stranded for good; when
   * the file is broken for some other reason, pieces of it would go -- a
   * living item's `]` and `}` with them. Real debris, typing that landed in
   * something removed, is a value or keystrokes: balanced.
   */
  const piecesOf = (stray: Parameters<Judge["shouldDrop"]>[0]) =>
    stray.runs[0].pieces.map(({ offset, length }) => text.slice(offset, offset + length)).join("");
  if (!format.keyedLists?.length)
    return { ...judge, shouldDrop: (stray, all) => !clean && isBalanced(piecesOf(stray)) && judge.shouldDrop(stray, all) };
  /** The keyed lists' items that read whole: an object, intact, with an id. While the file does not read, wherever one is. */
  const whole: Span[] = !clean ? wholeObjectsIn(text, /\{\s*"id"\s*:\s*"/g, parses) : format.keyedLists.flatMap((path) =>
    (nodeAt(projection, path)?.children ?? []).filter(
      (item) => item.kind === "object" && item.intact && typeof item.children.find((child) => child.key?.name === "id")?.value === "string",
    ),
  );
  /**
   * What a run's text is: whole items, each from its first character to its
   * last, with commas and spaces between; only commas and spaces; or
   * something else (undefined). A change INSIDE an item is not an item. An
   * item may run across the run's pieces -- one of its values since changed
   * by somebody else -- as long as it starts and ends inside the run.
   */
  const classifyPieces = (pieces: readonly Span[]): "items" | "separators" | undefined => {
    if (pieces.length === 0) return undefined;
    const last = pieces[pieces.length - 1].offset + pieces[pieces.length - 1].length;
    let items = false;
    let at = pieces[0].offset;
    for (let piece = 0; piece < pieces.length; ) {
      if (at >= pieces[piece].offset + pieces[piece].length) {
        piece++;
        if (piece < pieces.length) at = Math.max(at, pieces[piece].offset);
        continue;
      }
      const item = whole.find((one) => one.offset === at);
      if (item) {
        if (item.offset + item.length > last) return undefined;
        items = true;
        at = item.offset + item.length;
      } else if (text[at] === "," || /\s/.test(text[at])) at++;
      else return undefined;
    }
    return items ? "items" : "separators";
  };
  /** Plain values straight inside a keyed list: debris, since its items are objects. */
  const bare: Span[] = format.keyedLists.flatMap((path) =>
    (nodeAt(projection, path)?.children ?? []).filter((item) => item.kind !== "object" && item.kind !== "array" && item.kind !== "missing"),
  );
  /** Where each of the keyed lists' items begins. */
  const starts = new Set(
    format.keyedLists.flatMap((path) => (nodeAt(projection, path)?.children ?? []).filter((item) => item.kind === "object").map((item) => item.offset)),
  );
  /** Whether a run is somebody adding an item: past its separators, which can be a piece of their own, it opens with the `{` of one of those items. */
  const adds = (run: Parameters<Judge["matters"]>[0]["runs"][number]) => {
    const first = run.pieces.find(({ offset, length }) => !/^[\s,]*$/.test(text.slice(offset, offset + length)));
    if (first === undefined) return false;
    const piece = text.slice(first.offset, first.offset + first.length);
    const lead = /^[\s,]*/.exec(piece)![0].length;
    // An item the parse reads as one, or -- while debris beside it keeps the parse from it -- one that opens with its id.
    return lead < first.length && (starts.has(first.offset + lead) || /^\{\s*"id"\s*:/.test(piece.slice(lead)));
  };
  return {
    ...judge,
    spared: (clearing) => spareWhole(text, whole, clearing),
    /**
     * Two people adding an item each in one place are not a collision: both
     * items stay, side by side -- a card each, hydrogens filled in while
     * somebody adds an atom. Asked the shared way, a run is everything its
     * client wrote across the conflict, so once somebody has typed into one
     * of the new items, or the list is broken for a stray comma near, the
     * additions looked like a collision and one whole item was dropped
     * (`.circuit`'s and `.molecule`'s loss soaks, five people). Read two
     * ways: runs that are whole items with only commas between (`classifyPieces`),
     * or runs that each open by adding an item (`adds`) -- the second also
     * while debris keeps the parse from reading the item whole. A comma too
     * many is `strayCommas`'s to take; what is inside the items is settled
     * on its own.
     */
    matters: (conflict) => {
      const runs = conflict.runs.map((run) => classifyPieces(run.pieces));
      if (runs.includes("items") && runs.every((one) => one !== undefined)) return false;
      if (conflict.runs.length > 1 && conflict.runs.some(adds) && conflict.runs.every((run) => adds(run) || /^[\s,]*$/.test(run.text)))
        return false;
      return judge.matters(conflict);
    },
    /**
     * Otherwise: typing that went into a string somebody removed at the same moment,
     * and that holds a quote: written as `\"`, it reads as the edge of a
     * string token once its string is gone, and the shared rule never cuts
     * a token. Text that is a string's inside, with an escaped quote, can only
     * have been typed inside a string -- so stranded, it goes.
     */
    shouldDrop: (stray, all) => {
      /**
       * A FILE THAT READS CLEANLY keeps everything in it, as a notebook
       * does: an item that was moved is an insertion beside text that has
       * since gone, and judged as debris its pieces that look like entries
       * would be cut out of a perfectly good item.
       */
      if (clean) return false;
      // Nor inside an item that reads whole: it is part of that item, wherever its pieces were first typed.
      // Nor one that HOLDS a whole item: a moved item's copy, written with the separator after it, is
      // that item -- dropped as debris, a part somebody only moved would vanish (`.circuit`'s loss soak).
      if (whole.some((item) => within(stray, item) || within(item, stray))) return false;
      /**
       * Nor whole items with only commas and spaces between them: somebody's
       * insertion -- a card added, hydrogens filled in -- after an item that
       * has since been removed. Stranded (what it was written after is gone),
       * it is still exactly the items it was, and the rule below would take
       * every one of them whenever the list is broken for some other reason.
       */
      if (classifyPieces(stray.runs[0].pieces) === "items") return false;
      /**
       * A bare value straight inside a keyed list -- whose items are only ever
       * objects -- is what typing into an item somebody removed at once
       * leaves: a note's `6` set in a track that was deleted. The shared rule
       * never cuts a number or string token (a value typed over looks
       * stranded too), so without this the list stays broken for good.
       */
      if (bare.some((value) => overlaps(stray, value))) return true;
      const strayText = stray.runs[0]?.text ?? "";
      if (strayText.includes('\\"') && /^(?:[^"\\\u0000-\u001f]|\\.)*$/.test(strayText)) return true;
      return isBalanced(piecesOf(stray)) && judge.shouldDrop(stray, all);
    },
    betweenItems: () => [
      ...laterCopies(text, projection, format.keyedLists!),
      ...(sharedText ? strayCommas(sharedText, text, projection, format.keyedLists!) : []),
    ],
    extra: () => [...(judge.extra?.() ?? []), ...listDebris(text, projection, format.keyedLists!)],
  };
};
