/**
 * How a board settles what people did at once -- the same way on every
 * client, so that clients settling one conflict at once delete the same
 * characters (see the top of `text-records.ts`).
 *
 * `settle` is the one entry: the shared rules (`json/settle.ts`'s
 * `settlement`), judged for a board (`matters`, `shouldDrop`) with values two
 * people glued together pulled apart (`unglue`); then, when nothing is left
 * for those, a comma where one is missing (`separate`), a record that is
 * there twice made one (`dropEarlierCopies`), and
 * the last resort, a damaged record written out again (`rewriteDamaged`).
 * Where the records are is `board-file.ts`'s `Look`.
 */
import type * as Y from "yjs";

import { type Edit } from "../../json/compile";
import { project, walk, type Span } from "../../json/parse";
import { isTyping, numberRun, overlaps, settlement, within, worthShowing, type Policy } from "../../json/settle";
import type { Crossings } from "../../json/crossings";
import { conflictsIn, forksIn, looksLikeEntry, straysIn, findBurstOrigin, write, type Conflict } from "../../json/shared";
import { idsOfRecordsIn, parsesAs, recordsAnywhereIn, type Look } from "./board-file";
import { isPlain } from "./edits";

const end = (span: Span) => span.offset + span.length;

/**
 * What on a board is TEXT, typed into a character at a time: the `text` of
 * a label's rich text, and nothing else. Colors, ids, kinds and the rest
 * are atomic -- two people changing one leave one of them -- and tldraw
 * writes them so, a whole token at a time.
 */
export const BOARD: Policy = { text: (path, kind) => kind === "string" && path.at(-1) === "text" };

/**
 * The keys, if `raw` is one or more whole `"key": value` entries (with the
 * comma that joins them to their neighbors); undefined if it is not.
 */
const wholeEntries = (raw: string): string[] | undefined => {
  const inner = raw.trim().replace(/^,/, "").replace(/,$/, "");
  if (!inner.trim().startsWith('"')) return undefined;
  try {
    const parsedValue = JSON.parse(`{${inner}}`) as unknown;
    if (!isPlain(parsedValue)) return undefined;
    return Object.keys(parsedValue);
  } catch {
    return undefined;
  }
};

/** A whole JSON number or literal, or a whole string: what each half of a glued value must be. */
const GLUED_HALF = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null|"([^"\\]|\\.)*")$/;

/**
 * The values of some JSON text that run straight on into another -- `-2-1`,
 * `truefalse`, `"J""9"` -- outside strings: two set at once and glued, or
 * not, as who typed which half says. A string counts only as a property's
 * value: two strings side by side in a list are two items missing a comma.
 */
const gluedValues = (raw: string) => {
  const out: { offset: number; text: string }[] = [];
  const bare = /[0-9A-Za-z+\-.]/;
  /** Where the token starting at `at` ends. */
  const tokenEnd = (at: number) => {
    if (raw[at] === '"') {
      let i = at + 1;
      for (; i < raw.length && raw[i] !== '"'; i++) if (raw[i] === "\\") i++;
      return i + 1;
    }
    let i = at;
    while (i < raw.length && bare.test(raw[i])) i++;
    return i;
  };
  for (let i = 0; i < raw.length; ) {
    if (raw[i] !== '"' && !bare.test(raw[i])) {
      i++;
      continue;
    }
    const start = i;
    let tokens = 0;
    let strings = 0;
    while (i < raw.length && (raw[i] === '"' || bare.test(raw[i]))) {
      if (raw[i] === '"') strings++;
      i = tokenEnd(i);
      tokens++;
    }
    const text = raw.slice(start, i);
    const value = /:\s*$/.test(raw.slice(0, start));
    if (strings === 0 ? !GLUED_HALF.test(text) : tokens > 1 && value) out.push({ offset: start, text });
  }
  return out;
};

/** The parts of a Yjs `Item` read here. */
type Item = {
  deleted: boolean;
  length: number;
  countable: boolean;
  right: Item | null;
  id: { client: number; clock: number };
  origin: { client: number; clock: number } | null;
  rightOrigin: { client: number; clock: number } | null;
  content: { str?: string };
};

type Piece = ReturnType<typeof livePieces>[number];

/**
 * Whether two runs side by side were typed with neither knowing the other:
 * the right one was not typed after a character of the left, and the left's
 * next character, when it was typed, was not one of the right's. Typing into
 * a value always knows one of its neighbors.
 */
const blind = (text: Y.Text, left: Piece[], right: Piece[]) => {
  const among = (id: Item["origin"], pieces: Piece[]) =>
    id !== null &&
    pieces.some((piece) => piece.items.some((item) => item.id.client === id.client && id.clock >= item.id.clock && id.clock < item.id.clock + item.length));
  return !among(findBurstOrigin(text, right[0].items[0]), left) && !among(left.at(-1)!.items.at(-1)!.rightOrigin, right);
};

/**
 * The live characters of `text[from, to)`, by who typed them: runs of one
 * client each, and whether deleted text lies just before a run.
 */
const livePieces = (text: Y.Text, from: number, to: number) => {
  const out: { offset: number; text: string; client: number; afterDeletion: boolean; items: Item[] }[] = [];
  let offset = 0;
  let hasDeletionBefore = false;
  for (let item = (text as unknown as { _start: Item | null })._start; item !== null && offset < to; item = item.right) {
    if (item.deleted) {
      hasDeletionBefore = true;
      continue;
    }
    if (!item.countable) continue;
    const str = item.content.str ?? "";
    const start = Math.max(from, offset);
    const stop = Math.min(to, offset + item.length);
    if (start < stop) {
      const piece = str.slice(start - offset, stop - offset);
      const last = out.at(-1);
      if (last && last.client === item.id.client && !hasDeletionBefore) {
        last.text += piece;
        last.items.push(item);
      } else out.push({ offset: start, text: piece, client: item.id.client, afterDeletion: hasDeletionBefore, items: [item] });
    }
    if (offset + item.length > from) hasDeletionBefore = false;
    offset += item.length;
  }
  return out;
};

/** What settling reads of a board, and writes through: the `TextRecords`' own, lent to it for one round. */
export type Board = {
  /** The file's shared text. */
  text: Y.Text;
  /** The text each record was last read from or written as: one whose text is still that has nothing new to settle. */
  raw: ReadonlyMap<string, string>;
  /** Every record as the board last read or wrote it: what a damaged record is written back as. */
  current: ReadonlyMap<string, unknown>;
  /** What reached this copy from somebody who had not heard what was done there: only then is there anything to settle. */
  crossings: Crossings;
  /** Whose writes settlements are: read back like anybody else's change. */
  origin: object;
  /** Called after every write, so the file gets stored. */
  onWrite: () => void;
};

/**
 * Settle every conflict there is to settle, the same way every client
 * does (see the top of `text-records.ts`). True if anything was written.
 */
export const settle = (look: Look, board: Board): boolean => {
  if (look.status === "empty") return false;
  // Between whole shapes a comma missing or a shape twice is nobody's edit to finish: it is mended whoever left it.
  if (!board.crossings.any && !board.crossings.isAsFound) return separate(look, board) || dropEarlierCopies(look, board);
  let all: Conflict[] | undefined;
  const edits = settlement(board.text, {
    matters: (conflict) => matters(look, conflict, (all ??= [...conflictsIn(board.text), ...forksIn(board.text)])),
    // Numbers glued across a deletion: only in records that just changed.
    numbers: () => {
      const numbers: Span[] = [];
      for (const entry of look.shape?.records?.entries ?? []) {
        const raw = look.text.slice(entry.value.offset, end(entry.value));
        if (board.raw.get(entry.key) === raw) continue;
        for (const node of walk(project(raw, "json").root))
          if (node.kind === "number") {
            const run = numberRun(raw, node);
            numbers.push({ offset: run.offset + entry.value.offset, length: run.length });
          }
      }
      return numbers;
    },
    shouldDrop: (stray) => shouldDrop(look, stray),
    spared: (clearing) => recordsTaken(look.text, clearing),
    extra: () => unglue(look, board),
  }, board.crossings);
  if (edits.length === 0) {
    if (separate(look, board) || dropEarlierCopies(look, board) || (board.crossings.any && rewriteDamaged(look, board))) return true;
    if (look.projection === undefined && damagedIn(look, board).length === 0) board.crossings.noteSettled();
    return false;
  }
  write(board.text, edits, board.origin);
  board.onWrite();
  return true;
};

/**
 * TWO VALUES SET AT ONCE, GLUED: `"x": -2-3`, `"open": truetrue`,
 * `"index": "J""9"`. One person set a value while another, who had already
 * seen a third person's setting of it, set it again over that: two
 * replacements of one value, but not siblings in the text -- the second
 * was typed against the third person's value, now deleted -- so no
 * conflict is found, and the seam test (`seamsIn`) wants a deleted right
 * neighbor, which this has not. What it does have: a value running
 * straight on into another, which is no value at all, the halves typed by
 * different people -- with deleted text between them, or side by side
 * with neither having seen the other's (`blind`). The higher client's half
 * is kept, as with any two values set at once. Deletions, chosen from the
 * shared structure: the same on every client.
 *
 * Left glued, the record would be rewritten whole (`rewriteDamaged`), and
 * a record is a whole shape: every step of a derivation, and whatever
 * somebody had just typed into one.
 */
const unglue = (look: Look, board: Board): Edit[] => {
  const edits: Edit[] = [];
  for (const entry of look.shape?.records?.entries ?? []) {
    const raw = look.text.slice(entry.value.offset, end(entry.value));
    if (board.raw.get(entry.key) === raw || parsesAs(entry.key, raw)) continue;
    for (const token of gluedValues(raw)) {
      const [start, stop] = [token.offset, token.offset + token.text.length];
      const from = entry.value.offset + start;
      const pieces = livePieces(board.text, from, entry.value.offset + stop);
      for (let n = 1; n < pieces.length; n++) {
        const [left, right] = [pieces.slice(0, n), pieces.slice(n)];
        const text = (part: typeof pieces) => part.map((one) => one.text).join("");
        if (left.at(-1)!.client === right[0].client || !(right[0].afterDeletion || blind(board.text, left, right))) continue;
        if (!GLUED_HALF.test(text(left)) || !GLUED_HALF.test(text(right))) continue;
        const keepLeft = Math.max(...left.map((one) => one.client)) > Math.max(...right.map((one) => one.client));
        const losingSide = keepLeft ? right : left;
        edits.push({ offset: losingSide[0].offset, length: losingSide.reduce((sum, one) => sum + one.text.length, 0), content: "" });
        break;
      }
    }
  }
  return edits;
};

/**
 * Two whole entries inside a record touching with no comma between them
 * get one -- `{"a": 1}` and `{"b": 2}` added at once to an empty object
 * by two people come out as `{"a": 1"b": 2}`. An insertion, so not part of
 * settling, which only deletes; but the same one every client makes, at
 * the same place, and two of them made at once are two commas, which
 * settling takes back to one (a collision, one side kept). What
 * `JsonDocument` does for a keyed list's items. Only where two people's
 * insertions met (`isConcurrentSeam`); between two records, anywhere
 * (`commasMissingBetweenRecords`).
 */
const separate = (look: Look, board: Board): boolean => {
  if (!look.shape?.exact || look.status !== "board") return false;
  const at: number[] = commasMissingBetweenRecords(look);
  for (const entry of board.crossings.any ? (look.shape.records?.entries ?? []) : []) {
    const raw = look.text.slice(entry.value.offset, end(entry.value));
    if (board.raw.get(entry.key) === raw || parsesAs(entry.key, raw)) continue;
    for (const node of walk(project(raw, "json").root)) {
      if (node.kind !== "object" && node.kind !== "array") continue;
      for (let i = 1; i < node.children.length; i++) {
        const [before, after] = [node.children[i - 1], node.children[i]];
        if (!before.intact || !after.intact) continue;
        const [from, to] = [end(before.property ?? before), (after.property ?? after).offset];
        if (!/^\s*$/.test(raw.slice(from, to))) continue;
        if (isConcurrentSeam(board, entry.value.offset + from - 1, entry.value.offset + to + 1)) at.push(entry.value.offset + from);
      }
    }
  }
  if (at.length === 0) return false;
  write(board.text, at.map((offset) => ({ offset, length: 0, content: "," })), board.origin);
  board.onWrite();
  return true;
};

/**
 * Where one whole record runs on into the next with no comma. Mended whoever
 * left it so, unlike inside a record: nobody can add or remove a shape on
 * such a board, and no half-typed thing looks like this. The backend can
 * leave it so, when it has put back by its text what a room lost and the
 * browsers bring the same again (`Keeper._bring_forward`).
 */
const commasMissingBetweenRecords = (look: Look): number[] => {
  if (look.shape?.clean) return [];
  const records = recordsAnywhereIn(look.text);
  return records
    .slice(1)
    .map((after, n) => ({ from: end(records[n]), to: after.offset }))
    .filter(({ from, to }) => /^\s*$/.test(look.text.slice(from, to)))
    .map(({ from }) => from);
};

/**
 * Whether `text[from, to)` is where two people's insertions met: typed by
 * different clients, and nothing deleted there. A comma somebody deleted
 * leaves deleted text at the seam: that record is theirs, broken by hand
 * and held until they fix it, not mended behind their back.
 */
const isConcurrentSeam = (board: Board, from: number, to: number): boolean => {
  const pieces = livePieces(board.text, from, to);
  if (pieces.length < 2 || pieces.slice(1).some((one) => one.afterDeletion)) return false;
  return pieces[0].client !== pieces.at(-1)!.client;
};

/**
 * A record that is there twice, with no two people's insertions meeting for
 * the rules above to settle, goes down to the last of the two: the one
 * `JSON.parse` keeps and every board shows. Until then nobody can add or
 * remove a shape. The backend can leave it so, as it can leave a comma out
 * (`commasMissingBetweenRecords`). Each goes with the comma after it, and
 * every client deletes the same characters.
 */
const dropEarlierCopies = (look: Look, board: Board): boolean => {
  if (look.shape?.clean || look.status !== "board") return false;
  const records = recordsAnywhereIn(look.text).map((span) => ({ span, id: idsOfRecordsIn(look.text.slice(span.offset, end(span)))[0] }));
  const lastOf = new Map(records.map(({ id }, n) => [id, n]));
  const edits: Edit[] = [];
  for (const [n, { span, id }] of records.entries()) {
    if (lastOf.get(id) === n) continue;
    const next = records[n + 1].span;
    if (/^\s*,\s*$/.test(look.text.slice(end(span), next.offset))) edits.push({ offset: span.offset, length: next.offset - span.offset, content: "" });
  }
  if (edits.length === 0) return false;
  write(board.text, edits, board.origin);
  board.onWrite();
  return true;
};

/** The records that don't read. As it was last read or written, one does: not parsed again. */
const damagedIn = (look: Look, board: Board) =>
  (look.shape?.records?.entries ?? []).filter((entry) => {
    const raw = look.text.slice(entry.value.offset, end(entry.value));
    return board.raw.get(entry.key) !== raw && !parsesAs(entry.key, raw);
  });

/**
 * THE LAST RESORT, once every rule above has had its say: a record that
 * still does not parse, with signs of more than one person inside it, is
 * written out whole again as this client last knew it.
 *
 * Merges of three or more people's edits to one record, some having seen
 * some of the others, can leave damage no deletion-only rule can tell from
 * somebody's typing. Rewriting is not deletion-only -- but every client
 * replaces the SAME span from the SAME place, so their rewrites land as one
 * conflict of whole values, settled on the next read like any other.
 *
 * SIGNS OF MORE THAN ONE PERSON: a conflict, a fork or a stray inside the
 * record. A record broken by one person typing into it has none, and is
 * left to them -- held, and shown as it was, until they finish.
 */
const rewriteDamaged = (look: Look, board: Board): boolean => {
  if (!look.shape?.exact || look.status !== "board") return false;
  const damagedEntries = damagedIn(look, board).filter((entry) => board.current.has(entry.key));
  if (damagedEntries.length === 0) return false;
  const signs: Span[] = [...conflictsIn(board.text), ...forksIn(board.text), ...straysIn(board.text)];
  const rewrites = damagedEntries.filter((entry) => signs.some((sign) => overlaps(sign, entry.value)));
  if (rewrites.length === 0) return false;
  /**
   * INSERTED BEFORE the damaged value, then the value deleted -- not the
   * other way round. Typed after the character before the value, which is
   * live and nobody's run, rather than after the damaged value's last
   * character, which is somebody's: a rewrite typed against a run that
   * then loses would be taken for an edit of it and dropped (`deleteBuiltOn`).
   */
  board.text.doc!.transact(() => {
    for (const entry of [...rewrites].sort((a, b) => b.value.offset - a.value.offset)) {
      const json = JSON.stringify(board.current.get(entry.key));
      board.text.insert(entry.value.offset, json);
      board.text.delete(entry.value.offset + json.length, entry.value.length);
    }
  }, board.origin);
  board.onWrite();
  return true;
};

/** Whether a concurrent insertion made something nobody wrote -- the JSON editor's test. */
const matters = (look: Look, conflict: Conflict, all: Conflict[] = []): boolean => {
  // The same missing comma, put in by several boards at once (`separate`): one stays.
  if (!look.shape?.clean && conflict.runs.every((run) => run.pieces.map((piece) => look.text.slice(piece.offset, end(piece))).join("") === ","))
    return true;
  // Only where a record's span is known: a guessed one can hold the records after it.
  const entry = look.shape?.exact
    ? look.shape.records?.entries.find((one) => within(conflict, one.value))
    : undefined;
  if (entry) {
    const slice = look.text.slice(entry.value.offset, end(entry.value));
    const shiftedConflict: Conflict = {
      offset: conflict.offset - entry.value.offset,
      length: conflict.length,
      runs: conflict.runs.map((run) => ({
        ...run,
        pieces: run.pieces.map((piece) => ({ ...piece, offset: piece.offset - entry.value.offset })),
      })),
    };
    const projection = project(slice, "json");
    // Two people typing into one label: a merge, not a collision.
    if (isTyping(projection, shiftedConflict, BOARD)) return false;
    /**
     * Two people adding entries at one place inside a record -- a step
     * each, a point each -- leave whole entries side by side, never wrong
     * in themselves: the same as records between records (below). Judged
     * by what each run's span holds NOW, later edits inside it included,
     * since a conflict stays one for as long as neither side has heard
     * the other: an entry added rounds ago, typed into since, is judged
     * again whenever the record breaks for some other reason, and must
     * not be taken for a collision then.
     */
    /**
     * A collision INSIDE this one's span -- two people moving a step that
     * two others added at one place -- is settled first, on its own; this
     * one is judged on the next round, with what is inside it whole again.
     * Judged now, the step would not parse for the moves' glued indexes
     * and would be taken for a collision itself, and go.
     */
    if (all.some((other) => other !== conflict && within(other, conflict) && other.length < conflict.length && matters(look, other, all)))
      return false;
    const addedKeys = conflict.runs.map((run) => wholeEntries(look.text.slice(run.pieces[0].offset, end(run.pieces.at(-1)!))));
    if (addedKeys.every((keys) => keys !== undefined)) {
      // Unless the same key, both times: two people removing one step at once both mark it `"gone": true`, and one of them goes.
      const all = addedKeys.flatMap((keys) => keys!);
      return new Set(all).size !== all.length;
    }
    return worthShowing(projection, shiftedConflict) !== undefined;
  }
  /**
   * Different records added at one place, wherever that is: while something
   * else has the list broken, where it starts and ends is a guess.
   */
  const addedIds = conflict.runs.map((run) => idsOfRecordsIn(look.text.slice(run.pieces[0].offset, end(run.pieces.at(-1)!))));
  if (addedIds.every((ids) => ids.length > 0) && new Set(addedIds.flat()).size === addedIds.flat().length) return false;
  /**
   * BETWEEN RECORDS, two concurrent insertions are whole records side by
   * side, and never wrong in themselves -- even when the file is broken
   * for some other reason nearby. Settling one there would delete
   * somebody's new record, or what is left of it after later edits. The
   * one exception is the same id added twice: whole and valid, and one of
   * them has to go. Only ids nobody chose at random can do that, since
   * tldraw's own are random.
   */
  const list = look.shape?.records?.span;
  if (list !== undefined && within(conflict, { offset: list.offset + 1, length: list.length - 2 })) {
    if (look.shape?.clean) return false;
    const projection = look.projection ?? project(look.text, "json");
    const node = projection.root?.children.find((child) => child.key?.name === "records");
    return (node?.children ?? []).some(
      (child) => child.duplicate !== undefined && overlaps(child.property ?? child, conflict),
    );
  }
  // Around the list -- two people starting the same empty board.
  if (look.shape?.clean) return false;
  return worthShowing(look.projection ?? project(look.text, "json"), conflict) !== undefined;
};

/** Whether `inner` lies inside `outer` and reaches neither end of it. */
const strictlyWithin = (inner: Span, outer: Span) => inner.offset > outer.offset && end(inner) < end(outer);

/**
 * The records that clearing up would take the start or the end of, each with
 * the comma before it: it must leave them. Nobody removed them -- a removal
 * takes a record's own characters -- they only stand next to, or were typed
 * against, something that went. What it takes from INSIDE a record is
 * another matter: that is how a record is mended.
 */
const recordsTaken = (text: string, clearing: Span[]): Span[] =>
  recordsAnywhereIn(text)
    .filter((record) => clearing.some((one) => overlaps(one, record) && !strictlyWithin(one, record)))
    .map((record) => {
      const before = /[\s,]*$/.exec(text.slice(Math.max(0, record.offset - 64), record.offset))![0].length;
      return { offset: record.offset - before, length: record.length + before };
    });

/**
 * `span` without the commas and space at its ends. A record is added with
 * the comma that joins it to its neighbor, and once somebody has changed it
 * the first piece of it is that comma and only part of the record.
 */
const withoutSeparators = (text: string, span: Span): Span => {
  const raw = text.slice(span.offset, end(span));
  const [before] = /^[\s,]*/.exec(raw)!;
  const inside = raw.slice(before.length).replace(/[\s,]*$/, "");
  return { offset: span.offset + before.length, length: inside.length };
};

/**
 * Whether an insertion stranded by deletions on both sides is the remains
 * of an edit to a removed record: outside every record there still is, and
 * either breaking the file or looking like a property.
 */
const shouldDrop = (look: Look, stray: Conflict): boolean => {
  const core = withoutSeparators(look.text, stray);
  const inRecord = look.shape?.records?.entries.some((entry) => {
    if (!within(core, entry.property)) return false;
    return parsesAs(entry.key, look.text.slice(entry.value.offset, end(entry.value)));
  });
  if (inRecord) return false;
  /**
   * NOT LOOKED FOR HERE: the remains of an edit to something removed from
   * INSIDE a record that stayed -- a step of worked steps, a paragraph of a
   * label. The scan of the board looks no deeper than the records, so it
   * finds the file clean and those are kept; the record no longer parses, and
   * is left to the last resort (`rewriteDamaged`), which writes it whole from
   * one client's copy.
   */
  /**
   * Kept too: whole records, such as one added next to a record somebody
   * removed at the same moment, typed against that record's brace. It is a
   * new record, and it parses.
   */
  const holdsRecords = look.shape?.records?.entries.some(
    (entry) =>
      within(entry.property, stray) &&
      parsesAs(entry.key, look.text.slice(entry.value.offset, end(entry.value))),
  );
  if (holdsRecords) return false;
  /**
   * And a whole record VALUE for the key it sits under -- a record written
   * out whole (`rewriteDamaged`) where earlier rounds left deleted text
   * behind: Yjs types an insertion after deleted text, so its neighbors
   * on both sides can be deleted ones, and it looks stranded. It is the
   * one part of that record nobody should drop.
   */
  const ownValue = look.shape?.records?.entries.some(
    (entry) => within(stray, entry.property) && parsesAs(entry.key, stray.runs[0].text),
  );
  if (ownValue) return false;
  /**
   * Otherwise it is part of no record: dropped when it looks like a
   * property, or whenever the file does not parse cleanly. Not only where
   * the parser points -- several people's edits to one removed record
   * strand several pieces side by side, and the parser names one place for
   * all of them, often the end of the file.
   */
  return looksLikeEntry(stray.runs[0].text) || !look.shape?.clean;
};
