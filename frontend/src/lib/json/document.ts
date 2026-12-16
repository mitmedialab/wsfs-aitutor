/**
 * A structured document of one format -- a flashcard deck, a beat -- as its
 * file's JSON text, for an editor made for that format.
 *
 * Everything the plain JSON tree has, addressed by PATH rather than by what
 * is on screen, so that a format's own editor and the tutor can both say
 * "set `tracks[2].pattern[5]` to 1" or "the front of card 3 now reads ...":
 *
 *   - `apply`/`at`: an action compiled to the smallest text edit
 *     (`compile.ts`), so two people changing different things never touch
 *     each other's text, and changing one thing replaces one token.
 *   - `type`: a string the format calls text, written as the keystrokes
 *     that changed it -- so two people typing into one card's back merge
 *     character by character, which is what makes it text (`settle.ts`).
 *   - one settler on the shared text with the format's `Policy`, on every
 *     client with the document open, so what two people did at once settles
 *     the same way everywhere.
 *   - undo of this editor's own writes, and nobody else's.
 *
 * The format's editor reads `value` (the last value that parsed: a document
 * being fixed in its text still shows) and writes only through here. It
 * holds nothing the text does not say.
 */
import * as Y from "yjs";

import { compile, jsonTextEdit, targetOf, type Action, type Edit } from "./compile";
import { project, valueOf, walk, type Json, type Node, type Projection, type Segment, type Span } from "./parse";
import { documentJudge, overlaps, PLAIN, Settler, within, type Judge, type Policy } from "./settle";
import { conflictsIn, forksIn, strandedIn, undoerFor, write } from "./shared";
import { Moves } from "./moves";
import { Structured, type Outcome } from "./structured";

/**
 * What a document format says about its JSON: what is text, how a file is
 * read into a `T`, and what a new file holds. `DECK`, `BEAT`, `CIRCUIT` and
 * `MOLECULE` are formats; {@link PLAIN_FORMAT} is any JSON.
 */
export type Format<T> = {
  /** What the format calls text: typed, and merged character by character. */
  policy: Policy;
  /** A new, empty document of this format, as the value written into an empty file. */
  empty: () => T;
  /** The file's value, as this format reads it: missing parts filled in, junk ignored. Never throws. */
  read: (value: Json | undefined) => T;
  /**
   * Lists whose items are told apart by an `id`. A move is a removal and an
   * insertion, so two people moving one item at once put it in twice: the
   * later copy goes, on every client.
   */
  keyed?: Segment[][];
};

/**
 * One change to a document, by path -- what the tutor asks for, and what a
 * format's editor can say too. A path is a list (`["cards", 2, "back"]`) or
 * the same written out (`cards[2].back`).
 */
export type DocEdit =
  | { op: "set"; path: PathLike; value: Json }
  | { op: "insert"; path: PathLike; index?: number; value: Json }
  | { op: "add"; path: PathLike; key: string; value: Json }
  | { op: "remove"; path: PathLike }
  | { op: "move"; path: PathLike; from: number; to: number };

/** A path as a list of segments, or written out: `cards[2].back`, `tracks.0.steps.4`. See {@link parsePath}. */
export type PathLike = Segment[] | string;

/** A path whose keyed lists' items are named by id rather than index. */
type Pinned = (Segment | { id: string })[];

/** Where an item this client moved is, to find it again (`Moves`); and where it was found. */
type Place = { list: Pinned; id: string };
type Found = { node: Node; path: Segment[] };

/** `cards[2].back`, `tracks.0.steps.4`, or a list already. */
export const parsePath = (path: PathLike): Segment[] => {
  if (Array.isArray(path)) return path;
  const out: Segment[] = [];
  for (const match of path.matchAll(/\[(\d+)\]|\[\s*"((?:[^"\\]|\\.)*)"\s*\]|([^.[\]]+)/g)) {
    if (match[1] !== undefined) out.push(Number(match[1]));
    else if (match[2] !== undefined) out.push(JSON.parse(`"${match[2]}"`));
    else out.push(/^\d+$/.test(match[3]) ? Number(match[3]) : match[3]);
  }
  return out;
};

/** How a {@link JsonDocument} writes, settles and repairs. */
export type Options = {
  /** Settle the text here (default). False when something else already does -- a plain JSON file's panel. */
  settle?: boolean;
  /** Refuse every write, the tutor's included ("this file is read-only"), and settle nothing. */
  readonly?: boolean;
  /** Called after every write, so the file gets stored. */
  wrote?: () => void;
  /** Default: a microtask. A view passes an animation frame. */
  schedule?: (callback: () => void) => void;
  /** How long a keyed list must sit broken, untouched, before `repair` writes it out again. Default 3 s. */
  repairAfter?: number;
};

const samePath = (a: readonly Segment[], b: readonly Segment[]) =>
  a.length === b.length && a.every((segment, index) => segment === b[index]);

/** The node at a path in a projection; for a duplicated key, the one `JSON.parse` keeps. */
export const nodeAt = (projection: Projection, path: readonly Segment[]): Node | undefined => {
  // A duplicated key: the one JSON.parse keeps.
  let found: Node | undefined;
  for (const node of walk(projection.root))
    if (samePath(node.path, path) && (found === undefined || node.duplicate !== "shadowed")) found = node;
  return found;
};

/** A document's value as two spaces of JSON, arrays of plain values on one line -- the way people and models read a grid. */
export const layout = (value: Json, indent = ""): string => {
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (value.every((one) => one === null || typeof one !== "object")) return `[${value.map((one) => JSON.stringify(one)).join(", ")}]`;
    const inner = `${indent}  `;
    return `[\n${value.map((one) => inner + layout(one, inner)).join(",\n")}\n${indent}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    const inner = `${indent}  `;
    return `{\n${keys.map((key) => `${inner}${JSON.stringify(key)}: ${layout(value[key], inner)}`).join(",\n")}\n${indent}}`;
  }
  return JSON.stringify(value);
};

/** Later copies of an id in a keyed list: removed, as compiled against this text, so the same on every client. */
export const laterCopies = (text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array" || list.broken) continue;
    const seen = new Set<string>();
    for (const item of list.children) {
      if (item.kind !== "object" || !item.intact) continue;
      const id = item.children.find((child) => child.key?.name === "id")?.value;
      if (typeof id !== "string") continue;
      if (!seen.has(id)) {
        seen.add(id);
        continue;
      }
      const compiled = compile(text, { op: "remove", target: targetOf(item) });
      if (compiled.ok && compiled.edits.every((edit) => edit.content === "")) edits.push(...compiled.edits);
    }
  }
  return edits;
};

/** Consecutive items of a keyed list, with the text between them. */
const gapsIn = (text: string, projection: Projection, lists: readonly Segment[][]) => {
  const out: { before: Node; after: Node; gap: string }[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array") continue;
    for (let n = 1; n < list.children.length; n++) {
      const [before, after] = [list.children[n - 1], list.children[n]];
      out.push({ before, after, gap: text.slice(before.offset + before.length, after.offset) });
    }
  }
  return out;
};

/**
 * What two people's concurrent removals and moves leave in a keyed list,
 * which nobody would type: a bare value among the items (the remains of a
 * removed one). Deletions, the same on every client.
 */
export const listDebris = (text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  /**
   * Only in text that parses. In broken text a "bare value" can be a
   * string the breakage left unterminated, running on into the next item;
   * removing it would take that item's text with it.
   */
  if (projection.root === undefined || projection.problems.length > 0) return [];
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array") continue;
    for (const item of list.children) {
      if (item.kind === "object" || item.kind === "missing" || !item.intact) continue;
      const compiled = compile(text, { op: "remove", target: targetOf(item) });
      if (compiled.ok && compiled.edits.every((edit) => edit.content === "")) edits.push(...compiled.edits);
      else edits.push({ offset: item.offset, length: item.length, content: "" });
    }
  }
  // Extra commas between items are `strayCommas`'s: it takes only those beside something deleted.
  return edits;
};

/** Where two whole items of a keyed list touch with no comma between them -- `}{`. */
export const missingSeparators = (text: string, projection: Projection, lists: readonly Segment[][]): number[] =>
  gapsIn(text, projection, lists)
    .filter(({ before, after, gap }) => before.kind === "object" && after.kind === "object" && before.intact && after.intact && /^\s*$/.test(gap))
    .map(({ before }) => before.offset + before.length);

/** Whether a piece of JSON opens as many brackets as it closes, never closing one it did not open (strings aside). */
export const balanced = (piece: string) => {
  let depth = 0;
  for (const char of piece.replace(/"(?:[^"\\]|\\.)*"?/g, "")) {
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") if (--depth < 0) return false;
  }
  return depth === 0;
};

/**
 * Commas left over between a keyed list's items, where items were removed
 * at once -- `{a},\n ,\n {c}` or `{a},\n ]` when one person removed the
 * last item and another moved the one before it. Only in a gap that is
 * nothing but whitespace and commas, and only where something was deleted
 * inside that gap or insertions collided in it: a comma somebody just typed
 * by hand borders nothing deleted, so it is never taken. Keeps one comma between two items and none
 * at either end; the same on every client.
 */
export const strayCommas = (shared: Y.Text, text: string, projection: Projection, lists: readonly Segment[][]): Edit[] => {
  // Where deletions are, by the visible offset they sit at.
  const deletedAt: number[] = [];
  let visible = 0;
  for (
    let item = (shared as unknown as { _start: { deleted: boolean; countable: boolean; length: number; right: unknown } | null })._start;
    item !== null;
    item = item.right as typeof item
  ) {
    if (!item.countable) continue;
    if (item.deleted) deletedAt.push(visible);
    else visible += item.length;
  }
  if (visible !== text.length) return [];
  /**
   * Or where insertions collided: two people adding an item at one place at
   * once each bring a comma (`{a},\n ,\n {b}`), with nothing deleted. Not
   * somebody's typing either -- one person's typing collides with nothing.
   */
  const collided: Span[] = [...conflictsIn(shared), ...forksIn(shared)];
  if (deletedAt.length === 0 && collided.length === 0) return [];
  const deletedWithin = (from: number, to: number) =>
    deletedAt.some((at) => at >= from && at <= to) || collided.some((span) => overlaps(span, { offset: from, length: to - from }));
  const edits: Edit[] = [];
  for (const path of lists) {
    const list = nodeAt(projection, path);
    if (list?.kind !== "array" || text[list.offset] !== "[" || text[list.offset + list.length - 1] !== "]") continue;
    const items = list.children;
    if (items.some((item) => !item.intact)) continue;
    const bounds = [list.offset + 1, ...items.flatMap((item) => [item.offset, item.offset + item.length]), list.offset + list.length - 1];
    for (let gap = 0; gap < bounds.length; gap += 2) {
      const [from, to] = [bounds[gap], bounds[gap + 1]];
      const between = text.slice(from, to);
      if (!/^[\s,]*$/.test(between) || !deletedWithin(from, to)) continue;
      const inner = gap > 0 && gap < bounds.length - 2;
      let kept = !inner;
      for (let at = from; at < to; at++) {
        if (text[at] !== ",") continue;
        if (!kept) kept = true;
        else edits.push({ offset: at, length: 1, content: "" });
      }
    }
  }
  return edits;
};

/** The format's judge: the shared rules with its policy, and its own lists kept to one of each id. */
export const formatJudge = (text: string, format: Pick<Format<unknown>, "policy" | "keyed">, shared?: Y.Text): Judge => {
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
  const piecesOf = (stray: Parameters<Judge["strayed"]>[0]) =>
    stray.runs[0].pieces.map(({ offset, length }) => text.slice(offset, offset + length)).join("");
  if (!format.keyed?.length)
    return { ...judge, strayed: (stray, all) => !clean && balanced(piecesOf(stray)) && judge.strayed(stray, all) };
  /** The keyed lists' items that read whole: an object, intact, with an id. */
  const whole: Span[] = format.keyed.flatMap((path) =>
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
  const madeOf = (pieces: readonly Span[]): "items" | "separators" | undefined => {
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
  const bare: Span[] = format.keyed.flatMap((path) =>
    (nodeAt(projection, path)?.children ?? []).filter((item) => item.kind !== "object" && item.kind !== "array" && item.kind !== "missing"),
  );
  /** Where each of the keyed lists' items begins. */
  const starts = new Set(
    format.keyed.flatMap((path) => (nodeAt(projection, path)?.children ?? []).filter((item) => item.kind === "object").map((item) => item.offset)),
  );
  /** Whether a run is somebody adding an item: its first piece is a separator, then the `{` of one of those items. */
  const adds = (run: Parameters<Judge["matters"]>[0]["runs"][number]) => {
    const first = run.pieces[0];
    if (first === undefined) return false;
    const piece = text.slice(first.offset, first.offset + first.length);
    const lead = /^[\s,]*/.exec(piece)![0].length;
    // An item the parse reads as one, or -- while debris beside it keeps the parse from it -- one that opens with its id.
    return lead < first.length && (starts.has(first.offset + lead) || /^\{\s*"id"\s*:/.test(piece.slice(lead)));
  };
  return {
    ...judge,
    /**
     * Two people adding an item each in one place are not a collision: both
     * items stay, side by side -- a card each, hydrogens filled in while
     * somebody adds an atom. Asked the shared way, a run is everything its
     * client wrote across the conflict, so once somebody has typed into one
     * of the new items, or the list is broken for a stray comma near, the
     * additions looked like a collision and one whole item was dropped
     * (`.circuit`'s and `.molecule`'s loss soaks, five people). Read two
     * ways: runs that are whole items with only commas between (`madeOf`),
     * or runs that each open by adding an item (`adds`) -- the second also
     * while debris keeps the parse from reading the item whole. A comma too
     * many is `strayCommas`'s to take; what is inside the items is settled
     * on its own.
     */
    matters: (conflict) => {
      const runs = conflict.runs.map((run) => madeOf(run.pieces));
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
    strayed: (stray, all) => {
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
      if (madeOf(stray.runs[0].pieces) === "items") return false;
      /**
       * A bare value straight inside a keyed list -- whose items are only ever
       * objects -- is what typing into an item somebody removed at once
       * leaves: a note's `6` set in a track that was deleted. The shared rule
       * never cuts a number or string token (a value typed over looks
       * stranded too), so without this the list stays broken for good.
       */
      if (bare.some((value) => overlaps(stray, value))) return true;
      const typed = stray.runs[0]?.text ?? "";
      if (typed.includes('\\"') && /^(?:[^"\\\u0000-\u001f]|\\.)*$/.test(typed)) return true;
      return balanced(piecesOf(stray)) && judge.strayed(stray, all);
    },
    extra: () => [
      ...(judge.extra?.() ?? []),
      ...laterCopies(text, projection, format.keyed!),
      ...listDebris(text, projection, format.keyed!),
      ...(shared ? strayCommas(shared, text, projection, format.keyed!) : []),
    ],
  };
};

const idOf = (value: Json | undefined) =>
  value !== null && typeof value === "object" && !Array.isArray(value) && typeof value.id === "string" ? value.id : undefined;

/**
 * What a damaged keyed list is written back as: every item that still reads
 * whole AS IT IS NOW -- with whatever was typed into it since the list last
 * read cleanly -- and only the damaged ones as they last read. Writing the
 * whole last clean list back threw away typing in items the damage never
 * touched (the loss soaks counted it). Items are in the order they are in
 * now; an item the damage hides is put back after the one it followed. An
 * item whose id is nowhere in the text any more was removed, and stays so.
 */
const mended = (list: Node, last: Json[], text: string): Json[] => {
  const before = new Map(last.map((item) => [idOf(item), item] as const));
  /**
   * Only what is shaped like this list's items: a list the damage left
   * unclosed is read as running on into the NEXT list, whose items have ids
   * too -- a molecule's bonds, read as atoms, were written into its atoms
   * and the bonds list was gone (a four-person storm).
   */
  const keys = new Set(last.flatMap((item) => (item !== null && typeof item === "object" && !Array.isArray(item) ? Object.keys(item) : [])));
  const fits = (child: Node) => last.length === 0 || child.children.every((one) => one.key === undefined || keys.has(one.key.name));
  const out: Json[] = [];
  const placed = new Set<string>();
  for (const child of list.children) {
    const id = child.kind === "object" ? child.children.find((one) => one.key?.name === "id")?.value : undefined;
    if (typeof id !== "string" || placed.has(id) || !fits(child)) continue;
    const now = child.intact ? valueOf(child) : undefined;
    const value = now !== undefined && idOf(now) === id ? now : before.get(id);
    if (value === undefined) continue;
    out.push(value);
    placed.add(id);
  }
  last.forEach((item, index) => {
    const id = idOf(item);
    if (id === undefined || placed.has(id) || !text.includes(JSON.stringify(id))) return;
    const after = last.slice(0, index).map(idOf).findLast((one) => one !== undefined && placed.has(one));
    out.splice(after === undefined ? 0 : out.findIndex((one) => idOf(one) === after) + 1, 0, item);
    placed.add(id);
  });
  return out;
};

/** The one stretch `before` -> `after` changed: where, how much of `before` went, and what came in. */
const splice = (before: string, after: string) => {
  const most = Math.min(before.length, after.length);
  let at = 0;
  while (at < most && before[at] === after[at]) at++;
  let end = 0;
  while (end < most - at && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { at, removed: before.length - at - end, inserted: after.slice(at, after.length - end) };
};

/**
 * A keystroke made on what a person SAW, done to the text as it is NOW.
 *
 * A box shows the last good reading while the file is broken (somebody's
 * typing mid-merge), and the file's text can be ahead of it: others'
 * characters the box has not shown yet. Writing the box's new value as it
 * stands would diff those away -- deleting what the person never saw (the
 * loss soaks found exactly this). So the person's change is taken as a
 * splice of what they saw (`seen` -> `typed`) and made on `now`: before or
 * after the others' change it moves with it; overlapping it, it deletes none
 * of theirs.
 */
export const rebase = (seen: string, typed: string, now: string): string => {
  if (now === seen) return typed;
  const ours = splice(seen, typed);
  const theirs = splice(seen, now);
  const made = (at: number, removed: number) => now.slice(0, at) + ours.inserted + now.slice(at + removed);
  if (ours.at + ours.removed <= theirs.at) return made(ours.at, ours.removed);
  if (ours.at >= theirs.at + theirs.removed) return made(ours.at + theirs.inserted.length - theirs.removed, ours.removed);
  // Overlapping: only what is before theirs is deleted; ours goes in beside theirs.
  return ours.at < theirs.at ? made(ours.at, Math.min(ours.removed, theirs.at - ours.at)) : made(theirs.at + theirs.inserted.length, 0);
};

/**
 * One document of one format, read from and written to its file's shared
 * text (see the top of this file). Read `value`; write through `edit` (by
 * path, as the tutor does) or the operations it is made of; `subscribe` to
 * hear of anybody's change; `destroy` when the view goes.
 *
 * @example
 * const doc = new JsonDocument(text, DECK, { wrote: save });
 * doc.edit([{ op: "set", path: "cards[0].back", value: "Mitochondria" }]);
 * // { ok: true, said: ["set cards[0].back: done"] }; `value` follows once read
 */
export class JsonDocument<T> {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly format: Format<T>;
  readonly options: Options;
  readonly structured: Structured;
  /** The tutor's writes: undone on their own, apart from the person's. */
  readonly tutorOrigin = { tutor: Math.random().toString(36).slice(2) };
  #tutorUndo: Y.UndoManager;
  #settler: Settler | undefined;
  #value: T;
  #listeners = new Set<() => void>();
  #unsubscribe: () => void;

  constructor(text: Y.Text, format: Format<T>, options: Options = {}) {
    this.text = text;
    this.format = format;
    this.options = options;
    this.structured = new Structured(text, {
      dialect: "json",
      readonly: options.readonly,
      wrote: options.wrote,
      schedule: options.schedule,
      settles: true,
    });
    this.#value = this.#read();
    this.#tutorUndo = undoerFor(text, this.tutorOrigin);
    this.#tutorUndo.on("stack-item-added", () => this.#tell());
    this.#tutorUndo.on("stack-item-popped", () => this.#tell());
    if (!options.readonly && options.settle !== false)
      this.#settler = new Settler(text, {
        judge: (now) => formatJudge(now, format, text),
        wrote: options.wrote,
        schedule: options.schedule,
      });
    this.#moves = options.readonly
      ? undefined
      : new Moves<Place, Found>(text, { find: this.#find, carry: this.#carry }, { settling: () => this.#settler?.origin, wrote: options.wrote });
    this.#unsubscribe = this.structured.subscribe(() => {
      this.#separate();
      this.#scheduleRepair();
      const next = this.#read();
      if (JSON.stringify(next) === JSON.stringify(this.#value)) return;
      this.#value = next;
      this.#tell();
    });
  }

  #tell() {
    for (const listener of this.#listeners) listener();
  }

  /** Whether there is a change of the tutor's to take back. */
  get canUndoTutor() {
    return this.#tutorUndo.canUndo();
  }

  /** Take back the tutor's last change, and nothing of anybody else's. */
  undoTutor() {
    this.#tutorUndo.undo();
    this.options.wrote?.();
  }

  /**
   * Changes by path, one after another, each as the smallest edit there is;
   * a string the format calls text is typed rather than replaced, so a
   * person typing in it keeps their typing. What each did, in order.
   *
   * `seen`: the text these edits were worked out from -- what the tutor last
   * read. Without it, paths and values are taken as meaning the text as it is
   * NOW, and an editor that read the file a while ago (a model thinking for
   * ten seconds) writes over whatever happened since: a `set` on a field
   * erases what a student typed into it meanwhile, and `cards[2]` is somebody
   * else's card once a card has been added in front of it. With it, each
   * edit means what it meant in that text: an item of a keyed list is found
   * again by its id (and an edit to one removed meanwhile is refused), and a
   * text field is set the way a keystroke is -- the editor's change to what
   * it saw, made to what is there now (`rebase`). The edits of one call are
   * worked out in sequence, each on the text the ones before it left, so the
   * text they mean moves on with them.
   */
  edit(edits: DocEdit[], by: "person" | "tutor" = "person", seen?: string): { ok: boolean; said: string[] } {
    const said: string[] = [];
    let ok = true;
    const origin = by === "tutor" ? this.tutorOrigin : this.structured.origin;
    this.#origin = origin;
    const looking = seen === undefined ? undefined : this.#lookingAt(seen);
    try {
      for (const one of edits) {
        const asked = parsePath(one.path ?? []);
        const path = looking ? this.#follow(asked, looking) : asked;
        let outcome: Outcome;
        if (path === undefined) outcome = { ok: false, why: "it was removed by somebody else since you read the file" };
        else
          switch (one.op) {
            case "set": {
              const node = this.node(path);
              const was = looking?.node(asked);
              outcome =
                typeof one.value === "string" && node?.kind === "string" && this.format.policy.text?.(node.path, "string")
                  ? this.type(path, one.value, was?.kind === "string" ? (was.value as string) : undefined)
                  : this.set(path, one.value);
              break;
            }
            case "insert": {
              const list = this.node(path);
              const index = one.index ?? (looking ? looking.node(asked)?.children.length : undefined) ?? list?.children.length ?? 0;
              outcome = this.insert(path, looking ? this.#followIndex(asked, path, index, looking, "after") : index, one.value);
              break;
            }
            case "add":
              outcome = this.add(path, one.key, one.value);
              break;
            case "remove":
              outcome = this.remove(path);
              break;
            case "move": {
              const from = looking ? this.#followIndex(asked, path, one.from, looking, "at") : one.from;
              const to = looking ? this.#followIndex(asked, path, one.to, looking, "at") : one.to;
              outcome = from < 0 ? { ok: false, why: "it was removed by somebody else since you read the file" } : this.move(path, from, to);
              break;
            }
            default:
              outcome = { ok: false, why: `no such change: ${(one as { op?: string }).op}` };
          }
        // The text the editor means moves on with its own edits.
        if (outcome.ok) looking?.edit([one]);
        said.push(`${(one as { op?: string }).op} ${pathText(asked)}: ${outcome.ok ? "done" : outcome.why}`);
        ok &&= outcome.ok;
      }
    } finally {
      this.#origin = undefined;
      looking?.destroy();
    }
    return { ok, said };
  }

  /** `seen` as a document of this format, to read and edit apart from the shared one; nothing when it does not read cleanly. */
  #lookingAt(seen: string): JsonDocument<T> | undefined {
    const doc = new Y.Doc();
    const text = doc.getText("seen");
    text.insert(0, seen);
    const scratch = new JsonDocument(text, this.format, { settle: false, repairAfter: 1e9 });
    if (scratch.projection.root === undefined || scratch.projection.problems.length > 0) {
      scratch.destroy();
      return undefined;
    }
    return scratch;
  }

  /** The id of a keyed list's item, at an index, in some document's text. */
  static #idAt(list: Node | undefined, index: number): string | undefined {
    const item = list?.children[index];
    const id = item?.kind === "object" ? item.children.find((child) => child.key?.name === "id")?.value : undefined;
    return typeof id === "string" ? id : undefined;
  }

  #keyed(path: readonly Segment[]) {
    return (this.format.keyed ?? []).some((list) => samePath(list, path));
  }

  /** A path as `looking` reads it, in the text now: every keyed list's index found again by its item's id. Nothing if one is gone. */
  #follow(asked: readonly Segment[], looking: JsonDocument<T>): Segment[] | undefined {
    const now: Segment[] = [];
    for (let n = 0; n < asked.length; n++) {
      const segment = asked[n];
      if (typeof segment === "number" && this.#keyed(asked.slice(0, n))) {
        const id = JsonDocument.#idAt(looking.node(asked.slice(0, n)), segment);
        if (id !== undefined) {
          const list = this.node(now);
          const found = list?.children.findIndex((_, at) => JsonDocument.#idAt(list, at) === id) ?? -1;
          if (found < 0) return undefined;
          now.push(found);
          continue;
        }
      }
      now.push(segment);
    }
    return now;
  }

  /**
   * An index into a list as `looking` reads it, in the list now: `at`, where
   * the item there now is; `after`, just after the item before it (an
   * insertion's place). Unchanged in a list that is not keyed; -1 if the item
   * meant is gone.
   */
  #followIndex(asked: readonly Segment[], path: readonly Segment[], index: number, looking: JsonDocument<T>, how: "at" | "after"): number {
    if (!this.#keyed(asked)) return index;
    const seenList = looking.node(asked);
    const list = this.node(path);
    const find = (id: string | undefined) => (id === undefined ? -1 : (list?.children.findIndex((_, at) => JsonDocument.#idAt(list, at) === id) ?? -1));
    if (how === "after") {
      if (index <= 0) return 0;
      const before = find(JsonDocument.#idAt(seenList, index - 1));
      return before < 0 ? Math.min(index, list?.children.length ?? 0) : before + 1;
    }
    return find(JsonDocument.#idAt(seenList, index));
  }

  /** Whose writes these are, while `edit` is working for somebody. */
  #origin: object | undefined;

  /** The document as the format reads it: what the text says, or what it last said when it did not parse. */
  get value(): T {
    return this.#value;
  }

  /** The text's tree as it is now, problems and all. */
  get projection(): Projection {
    return this.structured.state.projection;
  }

  /** Problems in the text, as a person or a model would want them said. */
  get problems() {
    return this.projection.problems.slice(0, 5).map(({ offset, line, message }) => ({ offset, line, message }));
  }

  /** Hear when `value`, or whether the tutor's change can be undone, changes. Returns the way to stop. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** An empty file becomes an empty document of this format. False if the file has anything in it, or is read-only. */
  begin(): boolean {
    if (this.options.readonly || this.text.toString().trim() !== "") return false;
    write(this.text, [{ offset: 0, length: 0, content: `${layout(this.format.empty() as Json)}\n` }], this.structured.origin);
    this.options.wrote?.();
    return true;
  }

  /** The node at a path in the text as it is now. */
  node(path: readonly Segment[]): Node | undefined {
    return nodeAt(this.projection, path);
  }

  /** Carry out one structured action as the smallest text edit (`compile.ts`), or say why not. */
  apply(action: Action): Outcome {
    if (this.#origin === undefined || this.#origin === this.structured.origin) return this.structured.apply(action);
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const compiled = compile(this.text.toString(), action, "json");
    if (!compiled.ok) return compiled;
    write(this.text, compiled.edits, this.#origin);
    this.options.wrote?.();
    return { ok: true };
  }

  /** Replace the value at a path: one token for a plain value. */
  set(path: readonly Segment[], value: Json): Outcome {
    const node = this.node(path);
    if (!node) return { ok: false, why: `nothing at ${pathText(path)}` };
    return this.apply({ op: "set", target: { offset: node.offset, path: [...path], kind: node.kind }, value });
  }

  /** Put a value into a list at `index` (its length to append). */
  insert(path: readonly Segment[], index: number, value: Json): Outcome {
    const node = this.node(path);
    if (node?.kind !== "array") return { ok: false, why: `${pathText(path)} is not a list` };
    return this.apply({
      op: "insert",
      target: { offset: node.offset, path: [...path], kind: node.kind },
      index: Math.max(0, Math.min(index, node.children.length)),
      value,
    });
  }

  /** Add a key to an object. */
  add(path: readonly Segment[], key: string, value: Json): Outcome {
    const node = this.node(path);
    if (node?.kind !== "object") return { ok: false, why: `${pathText(path)} is not an object` };
    return this.apply({ op: "add", target: { offset: node.offset, path: [...path], kind: node.kind }, key, value });
  }

  /** Remove the value at a path, with its key and comma. */
  remove(path: readonly Segment[]): Outcome {
    const node = this.node(path);
    if (!node) return { ok: false, why: `nothing at ${pathText(path)}` };
    return this.apply({ op: "remove", target: { offset: node.offset, path: [...path], kind: node.kind } });
  }

  /** Move a list's item from one place to another: removed, and put back where it goes. */
  move(path: readonly Segment[], from: number, to: number): Outcome {
    const list = this.node(path);
    const item = list?.children[from];
    if (list?.kind !== "array" || !item) return { ok: false, why: `no item ${from} in ${pathText(path)}` };
    if (to < 0 || to >= list.children.length || to === from) return { ok: false, why: "nowhere to move it" };
    const value = valueOf(item);
    if (value === undefined) return { ok: false, why: "it is being written" };
    const old = this.#remember(path, list, from);
    const removed = this.remove([...path, from]);
    if (!removed.ok) return removed;
    const inserted = this.insert(path, to, value);
    if (inserted.ok && old) this.#moves?.moved(old);
    return inserted;
  }

  /**
   * A string the format calls text, changed to `next`: written as the
   * characters that changed, so somebody typing in it at the same time keeps
   * their typing. A string the format does not call text is replaced whole.
   * Give `seen`, what the person's box showed before the keystroke, and the
   * keystroke is made on what the file says now (`rebase`).
   */
  type(path: readonly Segment[], typed: string, seen?: string): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const node = this.node(path);
    if (node?.kind !== "string") return { ok: false, why: `${pathText(path)} is not text` };
    // What the person did to what they saw, done to what is there now -- never undoing what they did not see.
    const next = seen === undefined ? typed : rebase(seen, typed, node.value as string);
    const raw = this.text.toString().slice(node.offset, node.offset + node.length);
    const before = JSON.stringify(node.value);
    // Written some other way (escapes of its own): replaced whole rather than diffed wrongly.
    if (raw !== before || !this.format.policy.text?.(node.path, "string")) return this.set(path, next);
    if (node.value === next) return { ok: true };
    const edit = jsonTextEdit(node.offset, before, JSON.stringify(next));
    write(this.text, [edit], this.#origin ?? this.structured.origin);
    this.options.wrote?.();
    return { ok: true };
  }

  /** Typing that was going on in an item this client moved, carried into where it went (`moves.ts`). */
  readonly #moves: Moves<Place, Found> | undefined;

  /** The item about to be moved, remembered for `Moves`. */
  #remember(path: readonly Segment[], list: Node, from: number) {
    if (this.#moves === undefined) return undefined;
    const pinned = this.#pin(path, this.projection);
    const id = JsonDocument.#idAt(list, from);
    if (!pinned || id === undefined) return undefined;
    return this.#moves.remember({ list: pinned, id }, list.children[from]);
  }

  /** Where an item this client moved is now: its one copy, or `wait` while there are two. */
  #find = (projection: Projection, place: Place): Found | "wait" => {
    const list = this.#unpin(place.list, projection);
    if (list === undefined || list === "ambiguous") return "wait";
    const listNode = nodeAt(projection, list);
    const index = (listNode?.children ?? []).flatMap((_, n) => (JsonDocument.#idAt(listNode, n) === place.id ? [n] : []));
    if (!listNode || index.length !== 1) return "wait";
    return { node: listNode.children[index[0]], path: [...list, index[0]] };
  };

  /** Each text field the typing changed, changed the same way where the item is now. */
  #carry = (before: Projection, after: Projection, projection: Projection, found: Found): Edit[] => {
    const edits: Edit[] = [];
    for (const node of walk(before.root)) {
      const there = node.kind === "string" ? nodeAt(after, node.path) : undefined;
      if (there?.kind !== "string" || there.value === node.value) continue;
      const field = nodeAt(projection, [...found.path, ...node.path]);
      if (field?.kind !== "string" || !field.intact || !this.format.policy.text?.(field.path, "string")) continue;
      const raw = JSON.stringify(field.value);
      if (projection.text.slice(field.offset, field.offset + field.length) !== raw) continue;
      const value = rebase(node.value as string, there.value as string, field.value as string);
      if (value !== field.value) edits.push(jsonTextEdit(field.offset, raw, JSON.stringify(value)));
    }
    return edits;
  };

  /** A path with each keyed list's index as its item's id, to find again however the list changes. */
  #pin(path: readonly Segment[], projection: Projection): Pinned | undefined {
    const pinned: Pinned = [];
    for (let n = 0; n < path.length; n++) {
      const segment = path[n];
      if (typeof segment === "number" && this.#keyed(path.slice(0, n))) {
        const id = JsonDocument.#idAt(nodeAt(projection, path.slice(0, n)), segment);
        if (id === undefined) return undefined;
        pinned.push({ id });
      } else pinned.push(segment);
    }
    return pinned;
  }

  /**
   * Where a pinned path is in `projection`, if its items are all still there.
   * `ambiguous` when an item is there twice -- two people moved it at once,
   * and settling has yet to take the later copy out.
   */
  #unpin(pinned: Pinned, projection: Projection): Segment[] | undefined | "ambiguous" {
    const path: Segment[] = [];
    for (const segment of pinned) {
      if (typeof segment === "object") {
        const list = nodeAt(projection, path);
        const matches = (list?.children ?? []).flatMap((_, n) => (JsonDocument.#idAt(list, n) === segment.id ? [n] : []));
        if (matches.length === 0) return undefined;
        if (matches.length > 1) return "ambiguous";
        const at = matches[0];
        path.push(at);
      } else path.push(segment);
    }
    return path;
  }

  /** Take back this editor's last write, and nobody else's. */
  undo(): Outcome {
    return this.structured.undo();
  }

  /** Make again what `undo` took back. */
  redo(): Outcome {
    return this.structured.redo();
  }

  /** Settle now rather than when scheduled. */
  flush() {
    this.#settler?.flush();
    this.#separate();
    this.#value = this.#read();
  }

  /** Its own repairs: not undone by anybody, and not anybody's typing. */
  readonly #repairs = { repairing: true };

  /**
   * Two whole items of a keyed list with no comma between them get one: an
   * insertion, so not part of settling (which only deletes) -- but the same
   * one every client makes, and two of them made at once are two commas
   * between whole items, which settling takes back to one.
   */
  #separate() {
    if (this.options.readonly || this.options.settle === false || !this.format.keyed?.length) return;
    const text = this.text.toString();
    const at = missingSeparators(text, project(text, "json"), this.format.keyed);
    if (at.length === 0) return;
    write(this.text, at.map((offset) => ({ offset, length: 0, content: "," })), this.#repairs);
    this.options.wrote?.();
  }

  /** The last resort's wait: cleared by any change, so it fires only once the text has been left alone. */
  #quiet: ReturnType<typeof setTimeout> | undefined;

  #scheduleRepair() {
    if (this.options.readonly || this.options.settle === false || !this.format.keyed?.length) return;
    clearTimeout(this.#quiet);
    if (this.projection.problems.length === 0) return;
    const seen = this.text.toString();
    // Quiet, and a moment more of this client's own: see `NotebookText`'s -- clients repairing at once delete more between them than any one meant to.
    const after = this.options.repairAfter ?? 3000;
    this.#quiet = setTimeout(() => {
      if (this.text.toString() === seen) this.repair();
    }, after + Math.random() * after);
  }

  /**
   * THE LAST RESORT, as a notebook has: a keyed list that is still broken
   * after every rule has had its say, with more than one person's edits in
   * it -- pieces of tracks moved and removed at once, stitched together, which
   * no deletion can take apart -- is written out whole again as this client
   * last read it. Only when the text has been left alone (`repairAfter`), so
   * somebody half-way through typing in the text is never written over; only
   * where there are signs of people at once (insertions that collided,
   * forked, or were stranded), so a person's own unfinished edit is never
   * taken for damage. Clients doing this at once write different lists in
   * the same place: one collision of two whole values, settled like any
   * other. True if it wrote.
   */
  repair(): boolean {
    if (this.options.readonly || this.options.settle === false || !this.format.keyed?.length) return false;
    const text = this.text.toString();
    const projection = project(text, "json");
    if (projection.problems.length === 0) return false;
    const lastGood = this.structured.state.lastGood;
    if (!lastGood || lastGood.problems.length > 0) return false;
    const signs: Span[] = [...conflictsIn(this.text), ...forksIn(this.text), ...strandedIn(this.text)];
    for (const path of this.format.keyed) {
      const list = nodeAt(projection, path);
      if (list?.kind !== "array") continue;
      const span = { offset: list.offset, length: list.length };
      if (!projection.problems.some((problem) => within({ offset: problem.offset, length: 0 }, span))) continue;
      if (!signs.some((sign) => overlaps(sign, span))) continue;
      const good = nodeAt(lastGood, path);
      const last = good ? valueOf(good) : undefined;
      if (!Array.isArray(last)) continue;
      const value = mended(list, last, text);
      const lineStart = text.lastIndexOf("\n", list.offset - 1) + 1;
      const indent = /^[ \t]*/.exec(text.slice(lineStart))![0];
      const json = layout(value, indent);
      /**
       * Where the list is: as the parse read it, or by layout -- from its
       * `[` to the `]` at the indent of the line it opens on -- because a
       * string left open by the damage swallows what follows, and the parse
       * then reads the list as ending somewhere else entirely.
       */
      const close = text.indexOf(`\n${indent}]`, list.offset);
      const spans = [
        { offset: list.offset, length: list.length },
        ...(text[list.offset] === "[" && close > list.offset ? [{ offset: list.offset, length: close + indent.length + 2 - list.offset }] : []),
      ];
      for (const at of spans) {
        /**
         * Only a rewrite that leaves the whole text reading cleanly. A broken
         * list can be read as running on to the end of the file, and
         * replacing that span would take the document's closing brace too.
         */
        const after = text.slice(0, at.offset) + json + text.slice(at.offset + at.length);
        const reads = project(after, "json");
        if (reads.root === undefined || reads.problems.length > 0) continue;
        // ...and keeps every keyed list the document had: a span read too long takes the next list with it.
        if (this.format.keyed!.some((other) => nodeAt(lastGood, other) !== undefined && nodeAt(reads, other) === undefined)) continue;
        this.text.doc!.transact(() => {
          this.text.insert(at.offset, json);
          this.text.delete(at.offset + json.length, at.length);
        }, this.#repairs);
        this.options.wrote?.();
        return true;
      }
    }
    return false;
  }

  /** Stop watching, settling and repairing the text. */
  destroy() {
    clearTimeout(this.#quiet);
    this.#moves?.destroy();
    this.#unsubscribe();
    this.#tutorUndo.destroy();
    this.#settler?.destroy();
    this.structured.destroy();
    this.#listeners.clear();
  }

  #read(): T {
    const state = this.structured.state;
    const projection = state.projection.root !== undefined && state.projection.problems.length === 0 ? state.projection : state.lastGood;
    const root = projection?.root;
    return this.format.read(root ? valueOf(root) : undefined);
  }
}

/** A path as a person reads it: `cards[2].back`, or `the document` for the root. */
export const pathText = (path: readonly Segment[]) =>
  path.length === 0 ? "the document" : path.map((one) => (typeof one === "number" ? `[${one}]` : `.${one}`)).join("").replace(/^\./, "");

/** Any JSON at all: every string is text. What a plain `.json` file is. */
export const PLAIN_FORMAT: Format<Json | undefined> = { policy: PLAIN, empty: () => ({}), read: (value) => value };

/** A plain JSON document in words: its shape at the top, and its problems. */
export const describeJson = (doc: JsonDocument<Json | undefined>) => {
  const value = doc.value;
  const shape =
    Array.isArray(value)
      ? `a list of ${value.length}`
      : value !== null && typeof value === "object"
        ? `an object with ${Object.keys(value).length} keys: ${Object.keys(value).slice(0, 40).join(", ")}`
        : value === undefined
          ? "nothing yet"
          : `a single ${typeof value}`;
  const problems = doc.problems;
  return [`JSON: ${shape}.`, ...(problems.length ? [`Problems in the text: ${problems.map((one) => `line ${one.line}: ${one.message}`).join("; ")}`] : [])].join("\n");
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { batch, bothMove, paths, staleBatch, staleTutor, tutorAndPerson, tutorOnRemoved, typedWhileMoved } from "./document.harness";

declare namespace JsonDocument {
  /** a path written out reads as the list it names */
  export type Paths = Expect<
    Invoke<typeof paths, []>,
    "=",
    [["cards", 2, "back"], ["tracks", 0, "steps", 4], ["meta", "a.b", "c"], ["cells", 1, "source"]]
  >;

  /**
   * the tutor rewrites a card's back while the person types at its end:
   * both are kept; the person's undo takes back only their typing, and
   * "undo the tutor's change" only the tutor's
   */
  export type TutorAndPerson = Expect<
    Invoke<typeof tutorAndPerson, []>,
    "=",
    {
      told: { ok: true; said: ["set cards[1].back: done"] };
      merged: "Inside the nucleus (in eukaryotes)";
      same: true;
      afterPersonUndo: "Inside the nucleus";
      canUndo: true;
      afterTutorUndo: "The nucleus";
    }
  >;

  /**
   * edits worked out from an old read mean what they meant in it: a field
   * rewritten keeps what the person typed into it since, and an index finds
   * its card though a card was added in front of it
   */
  export type StaleTutor = Expect<
    Invoke<typeof staleTutor, []>,
    "=",
    {
      told: { ok: true; said: ["set cards[1].back: done", "set cards[0].front: done"] };
      cards: ["n: New / ", "a: What does a mitochondrion make? / Makes ATP", "b: What holds the DNA? / Inside the nucleus (in eukaryotes)"];
    }
  >;

  /**
   * typing in a card while somebody else moves it is in the card where it
   * went -- carried there by the mover -- and only once
   */
  export type TypedWhileMoved = Table<
    typeof typedWhileMoved,
    [
      [args: [], expected: { moved: true; cards: ["b: The nucleus (in eukaryotes) / Not the cytoplasm", "a: Makes ATP / "]; same: true }],
      /** heard a keystroke at a time, as over a network: each carried over after the ones before it */
      [
        args: [back: ["The nucleus!", "The nucleus!!", "The nucleus!!!"], hint: "b", apart: true],
        expected: { moved: true; cards: ["b: The nucleus!!! / b", "a: Makes ATP / "]; same: true },
      ],
      [
        args: [back: ["The nuclei", "The nucleiX"], hint: "a", apart: true],
        expected: { moved: true; cards: ["b: The nucleusiX / a", "a: Makes ATP / "]; same: true },
      ],
      /**
       * quotes and backslashes: typed into the old copy they stand outside any
       * item as `\"`, which breaks the list for the parse until they are out
       */
      [
        args: [back: ["The nucleus\n", 'The nucleus\n"', 'The nucleus\n"丫', 'The nucleus\n"丫"'], hint: '"丫"', apart: false],
        expected: { moved: true; cards: ['b: The nucleus\n"丫" / "丫"', "a: Makes ATP / "]; same: true },
      ],
      [
        args: [back: ["The nucleus\n", 'The nucleus\n"', 'The nucleus\n"丫', 'The nucleus\n"丫"'], hint: "\\", apart: true],
        expected: { moved: true; cards: ['b: The nucleus\n"丫" / \\', "a: Makes ATP / "]; same: true },
      ],
    ]
  >;

  /** an edit to a card removed since the read is refused, and no other card is touched */
  export type TutorOnRemoved = Expect<
    Invoke<typeof tutorOnRemoved, []>,
    "=",
    { told: { ok: false; said: ["set cards[0].back: it was removed by somebody else since you read the file"] }; backs: ["The nucleus"] }
  >;

  /** a batch from an old read moves on with itself: its own new card is index 0, and the old read's index 2 is still card b */
  export type StaleBatch = Expect<
    Invoke<typeof staleBatch, []>,
    "=",
    {
      told: { ok: true; said: ["insert cards: done", "set cards[0].front: done", "set cards[2].back: done"] };
      cards: ["t: The tutor's / ", "a: What does a mitochondrion do? / Makes ATP", "p: Person's / ", "b: What holds the DNA? / The nucleus, inside a membrane"];
    }
  >;

  /** a batch of edits is done in order, each against what the last left; one that cannot be done is said, and the rest still are */
  export type Batch = Expect<
    Invoke<typeof batch, []>,
    "=",
    {
      told: {
        ok: false;
        said: ["insert cards: done", "set cards[0].front: done", "remove cards[1]: done", "set cards[9].back: nothing at cards[9].back"];
      };
      fronts: ["What does a mitochondrion make?", "What makes proteins?"];
      by: ["", "tutor"];
      valid: true;
    }
  >;

  /** both move one card at once: moved once, the same on both */
  export type BothMove = Expect<Invoke<typeof bothMove, []>, "=", { ids: ["b,a", "b,a"]; same: true }>;

  /** a keystroke on what was seen, made on what is there now: nothing unseen is deleted */
  export type Rebase = Table<
    typeof rebase,
    [
      /** nothing new: as typed */
      [args: ["cat", "cart", "cat"], expected: "cart"],
      /** theirs after: both */
      [args: ["cat", "Cat", "cats"], expected: "Cats"],
      /** theirs before: ours moves with it */
      [args: ["cat", "cats", "the cat"], expected: "the cats"],
      /** erasing on a stale box takes only what was erased */
      [args: ["cat", "ca", "black cat"], expected: "black ca"],
      /** the box was emptier than the file: typing adds, never removes */
      [args: ["", "x", "abc"], expected: "xabc"],
      /** overlapping: theirs stays */
      [args: ["abcd", "aXd", "abYcd"], expected: "aXYcd"],
    ]
  >;
}
