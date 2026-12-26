/**
 * A whiteboard's records, kept as JSON TEXT in the file's own shared `Y.Text`.
 *
 * The board is a projection of the text, the way the structured JSON editor
 * is (`lib/json`, starting at `json/parse.ts`): tldraw is one more
 * structured editor of the same document Monaco edits, and the text is the
 * only thing shared. That is what lets a board live in the file's ordinary
 * room -- kept by the server, stored as versions, restored from history --
 * and be opened as text by anybody who wants to see or fix what it says.
 *
 * THE FILE:
 *
 *   {
 *     "schema": {...tldraw's schema, one line...},
 *     "records": {
 *       "document:document": {...one record, one line...},
 *       "page:page": {...},
 *       "shape:abc": {...}
 *     }
 *   }
 *
 * One record per line, sorted by id, so a version's diff says which records
 * changed and a person can read it.
 *
 * READING (text -> records). Every change to the text, whoever made it, is
 * read back as records: a record whose text changed is parsed, and if it is a
 * record, it is what the board shows. A record whose text does not parse --
 * somebody is halfway through typing it -- is HELD: the board goes on showing
 * it as it last was, and will not change it, until the text is fixed.
 * Removals are only believed while the list of records itself parses, so a
 * stray bracket typed into the file does not make half the board vanish.
 *
 * WRITING (records -> text). A record the board changed is compared with its
 * text TOKEN BY TOKEN, and only the tokens that differ are replaced -- whole
 * tokens, as `lib/json/compile.ts` does it, so two people changing one value
 * leave two whole tokens for the conflict detector rather than one spliced
 * number -- but for a label's words, where only the characters that changed
 * are written. Dragging a shape rewrites its `x` and `y` and nothing else; a
 * stroke being drawn appends its new points before the `]`.
 *
 * WHY NOT THE JSON EDITOR'S OWN PARSE. `parse.ts` builds a node for every
 * value, which for a board of a hundred pen strokes is 80ms -- and a drag
 * writes every frame. Here the file is SCANNED for its top two levels only
 * (a few milliseconds, the same for any board), and a record is parsed only
 * when its text changed. The full, fault-tolerant parse runs only while the
 * file is broken at the level of the records, which is somebody editing it
 * by hand, and is where its problems have to be found and shown.
 *
 * CONFLICTS ARE SETTLED, NOT SHOWN. The JSON editor shows a conflict and lets
 * a person choose; a person dragging a shape cannot stop to choose. So every
 * client settles each conflict the SAME way on its own:
 *
 *   two people set one value at once   the higher client id's value is kept
 *   one value glued onto another        the same
 *   an edit to a record somebody        the edit is dropped -- removing a
 *     removed at the same moment         thing wins over changing it
 *
 * Every settlement only DELETES (but for a missing comma: see `settling.ts`), and every client chooses the same
 * characters to delete, so clients that settle the same conflict at once
 * delete the same characters -- which Yjs merges into one deletion. (Two
 * clients each keeping a DIFFERENT side would delete both; that is why the
 * JSON editor leaves the choice to a person, and why this one never varies.)
 *
 * THE PARTS. This file holds `TextRecords`, which reads the text into
 * records and writes the board's changes back; what it is made of is
 * beside it:
 * `board-file.ts` (the file's layout, and reading it fast: `scan`,
 * `byLines`), `edits.ts` (a change written as the tokens and entries it
 * changed, and merged onto what it was not read with) and `settling.ts`
 * (what people did at once, settled).
 */
import type * as Y from "yjs";

import { applyEdits, type Edit } from "../../json/compile";
import { Crossings } from "../../json/crossings";
import { project, type Json, type Problem, type Span } from "../../json/parse";
import { write } from "../../json/shared";
import { boardText, byLines, isRecordFor, parsesAs, scan, shapeOf, type Look, type Reading, type Recordlike } from "./board-file";
import { hasEntryChanges, entryEdits, mergeOnto, structuralEdits, tokenEdits } from "./edits";
import { settle } from "./settling";

/** What somebody else's change did to the records: what {@link TextRecords.subscribe} hears. */
export type Change<T> = {
  /** Records added or changed, as they now stand. */
  putRecords: T[];
  /** Ids no longer in the file. */
  removedIds: string[];
};

/** What {@link TextRecords.write}'s callback writes through. */
export type Writer<T> = {
  /** Add or replace a record, under its own id. */
  put: (record: T) => void;
  /** Take a record out, with its comma. */
  delete: (id: string) => void;
  /** Set the file's `"schema"`. */
  schema: (value: Json) => void;
};

/** How a {@link TextRecords} writes, and when it reads. */
export type Options = {
  /** Called after every write, so the file gets stored. */
  onWrite?: () => void;
  /** Write nothing and settle nothing. */
  readonly?: boolean;
  /**
   * When to read what somebody else changed. Default: a microtask. The
   * board passes an animation frame -- one read per frame however many
   * updates arrived in it.
   */
  schedule?: (callback: () => void) => void;
};

const end = (span: Span) => span.offset + span.length;

/** Whether two values are the same JSON: what a record read again is compared by. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((one, index) => same(one, other[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => key in right && same(left[key], right[key]));
};

// ── the records ──────────────────────────────────────────────────────────────

/**
 * A board's records as its file's shared text (see the top of this file):
 * read whenever the text changes, written only as edits of it. tldraw's
 * store is kept in step with it by `bindStore` (`binding.ts`).
 */
export class TextRecords<T extends Recordlike> {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly options: Options;
  /** This board's own writes: read back by nobody, since it already knows them. */
  readonly origin = { board: Math.random().toString(36).slice(2) };
  /** Settlements, which are read back like anybody else's change. */
  readonly #settlementOrigin = { settlement: this.origin.board };
  readonly #crossings: Crossings;

  /** Every record as this board last read or wrote it. */
  #current = new Map<string, T>();
  /** The text each record was last read from, so unchanged ones are not parsed again. */
  #raw = new Map<string, string>();
  #look: Look | undefined;
  #reading: Reading = { status: "empty", problems: [], heldIds: [] };
  #scheduled = false;
  #destroyed = false;
  #listeners = new Set<(change: Change<T>) => void>();
  #readers = new Set<(reading: Reading) => void>();

  #observe = (_event: Y.YTextEvent, transaction: Y.Transaction) => {
    this.#look = undefined;
    if (transaction.origin === this.origin) return;
    /**
     * Typing into this board's text, on this machine: stored like any write,
     * whether or not the editor's own watcher (`UserEdits`) reports it.
     */
    if (transaction.local && (transaction.origin as { ytext?: unknown } | null)?.ytext === this.text)
      this.options.onWrite?.();
    this.#schedule();
  };

  constructor(text: Y.Text, options: Options = {}) {
    this.text = text;
    this.options = options;
    this.#crossings = new Crossings(text, [this.#settlementOrigin]);
    text.observe(this.#observe);
    this.#read(this.#getLook());
  }

  get size() {
    return this.#current.size;
  }

  get(id: string): T | undefined {
    return this.#current.get(id);
  }

  all(): T[] {
    return [...this.#current.values()];
  }

  get reading(): Reading {
    return this.#reading;
  }

  /** What `"schema"` says, if the file has one and it parses. */
  get schema(): Json | undefined {
    const look = this.#getLook();
    const entry = look.shape?.members.find((one) => one.key === "schema");
    if (entry === undefined || !entry.intact) return undefined;
    try {
      return JSON.parse(look.text.slice(entry.value.offset, end(entry.value))) as Json;
    } catch {
      return undefined;
    }
  }

  /** Records put and removed by anybody else -- other people, Monaco, a restore. */
  subscribe(listener: (change: Change<T>) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Called now, and whenever what the text says about itself changes. */
  watch(reader: (reading: Reading) => void): () => void {
    this.#readers.add(reader);
    reader(this.#reading);
    return () => this.#readers.delete(reader);
  }

  /** Write a new board into an empty file. False if the file is not empty. */
  begin(schema: Json, records: T[]): boolean {
    if (this.options.readonly || this.text.toString().trim() !== "") return false;
    write(this.text, [{ offset: 0, length: this.text.length, content: boardText(schema, records) }], this.origin);
    for (const record of records) this.#current.set(record.id, JSON.parse(JSON.stringify(record)) as T);
    this.#raw.clear();
    this.#read(this.#getLook());
    this.options.onWrite?.();
    return true;
  }

  /**
   * Several changes as one edit of the text. Answers the ids it could NOT
   * write -- held records, or every change while the file is not a board --
   * so whoever asked can put back what the text still says.
   */
  write(edit: (writer: Writer<T>) => void): { refusedIds: string[] } {
    const sets = new Map<string, T>();
    const deletes = new Set<string>();
    let schema: { value: Json } | undefined;
    edit({
      put: (record) => {
        deletes.delete(record.id);
        sets.set(record.id, record);
      },
      delete: (id) => {
        sets.delete(id);
        deletes.add(id);
      },
      schema: (value) => (schema = { value }),
    });
    const everything = [...sets.keys(), ...deletes];
    if (this.options.readonly) return { refusedIds: everything };
    const look = this.#getSettledLook(everything);
    const records = look.shape?.records;
    if (look.status !== "board" || look.shape === undefined || records === undefined)
      return { refusedIds: everything };

    const { text } = look;
    const byKey = new Map(records.entries.map((entry) => [entry.key, entry]));
    const edits: Edit[] = [];
    const refusals: string[] = [];
    /** What each record now is, and the text it now has -- or undefined, gone. */
    const writtenRecords = new Map<string, { record: T; raw: string } | undefined>();
    const removals = new Set<string>();
    const additions: { key: string; json: string }[] = [];

    for (const id of deletes) {
      if (!byKey.has(id)) {
        writtenRecords.set(id, undefined);
        continue;
      }
      if (!records.sound) refusals.push(id);
      else {
        removals.add(id);
        writtenRecords.set(id, undefined);
      }
    }
    for (const [id, record] of sets) {
      const json = JSON.stringify(record);
      const entry = byKey.get(id);
      if (entry === undefined) {
        if (!records.sound) {
          refusals.push(id);
          continue;
        }
        additions.push({ key: id, json });
        writtenRecords.set(id, { record: JSON.parse(json) as T, raw: json });
      } else {
        // Held: somebody is part-way through typing it, and it is theirs until it parses.
        const raw = text.slice(entry.value.offset, end(entry.value));
        if (!entry.intact || (this.#raw.get(id) !== raw && !parsesAs(id, raw))) {
          refusals.push(id);
          continue;
        }
        /**
         * NOT READ YET: somebody else's change to this record reached the
         * text after this client last read it (reads wait for the next
         * frame), so `record` was made without it. Written as it is, the
         * difference from the text would take their change back out --
         * their keystrokes deleted by a keystroke of ours. So: ours merged
         * onto theirs (`mergeOnto`), and the read still to come tells
         * whoever asked what the record became.
         */
        const previousRaw = this.#raw.get(id);
        if (previousRaw !== undefined && previousRaw !== raw) {
          const mergedRecord = mergeOnto(JSON.parse(previousRaw), JSON.parse(json), JSON.parse(raw));
          const change = this.#changes(text, entry.value, JSON.stringify(mergedRecord));
          edits.push(...change.edits);
          writtenRecords.set(id, { record: JSON.parse(json) as T, raw: json });
          continue;
        }
        const change = this.#changes(text, entry.value, json);
        edits.push(...change.edits);
        writtenRecords.set(id, { record: JSON.parse(json) as T, raw: change.after });
      }
    }
    if (removals.size > 0 || additions.length > 0)
      edits.push(
        ...entryEdits(text, records, removals, additions, {
          separator: ",\n    ",
          colon: ": ",
          inside: "\n    $\n  ",
        }),
      );
    if (schema !== undefined) {
      const json = JSON.stringify(schema.value);
      const entry = look.shape.members.find((one) => one.key === "schema");
      if (entry?.intact) edits.push(...this.#changes(text, entry.value, json).edits);
      else if (entry === undefined)
        edits.push(
          ...entryEdits(
            text,
            { span: look.shape.root, entries: look.shape.members },
            new Set(),
            [{ key: "schema", json }],
            { separator: ",\n  ", colon: ": ", inside: "\n  $\n" },
          ),
        );
    }

    if (edits.length > 0) {
      write(this.text, edits, this.origin, { newFirst: true });
      this.options.onWrite?.();
    }
    for (const [id, now] of writtenRecords) {
      if (now === undefined) {
        this.#current.delete(id);
        this.#raw.delete(id);
      } else {
        this.#current.set(id, now.record);
        this.#raw.set(id, now.raw);
      }
    }
    return { refusedIds: refusals };
  }

  /** Read what has changed now, rather than when the schedule says. */
  flush() {
    this.#scheduled = false;
    if (this.#destroyed) return;
    let look = this.#getLook();
    if (!this.options.readonly && this.#settle(look)) look = this.#getLook();
    const change = this.#read(look);
    if (change.putRecords.length > 0 || change.removedIds.length > 0)
      for (const listener of this.#listeners) listener(change);
  }

  destroy() {
    this.#destroyed = true;
    this.text.unobserve(this.#observe);
    this.#crossings.destroy();
    this.#listeners.clear();
    this.#readers.clear();
  }

  // ── inside ─────────────────────────────────────────────────────────────────

  #schedule() {
    if (this.#scheduled || this.#destroyed) return;
    this.#scheduled = true;
    (this.options.schedule ?? queueMicrotask)(() => this.flush());
  }

  /** The text as a board, from the cache while the text has not changed. */
  #getLook(): Look {
    if (this.#look) return this.#look;
    const text = this.text.toString();
    let look: Look;
    if (text.trim() === "") look = { text, status: "empty" };
    else {
      const scannedShape = scan(text) ?? byLines(text);
      if (scannedShape) look = { text, status: scannedShape.records ? "board" : "not-a-board", shape: scannedShape };
      else {
        const projection = project(text, "json");
        const shape = shapeOf(projection);
        look = { text, status: shape?.records ? "board" : "not-a-board", shape, projection };
      }
    }
    this.#look = look;
    return look;
  }

  /**
   * The text as a board to write `ids` into. One of them that does not parse
   * need not be somebody part-way through typing it: two people's changes
   * that met in the text (`{"p1": {…}"p2": {…}}`) do not parse either, until
   * the next read settles them, and a change made in that moment was refused
   * and put back, with nothing to say so. So they are settled here first, as
   * that read would. What still does not parse is somebody's to finish.
   */
  #getSettledLook(ids: string[]): Look {
    let look = this.#getLook();
    // Each round settles what the one before uncovered. A few do: see `flush`, which has a read for each.
    for (let round = 0; round < 8 && !this.#isWritable(look, ids) && this.#settle(look); round++) look = this.#getLook();
    return look;
  }

  /** Whether every one of `ids` can be written as the text is now. */
  #isWritable(look: Look, ids: string[]): boolean {
    const records = look.shape?.records;
    if (look.status !== "board" || !records?.sound) return false;
    const asked = new Set(ids);
    return records.entries.every((entry) => {
      if (!asked.has(entry.key)) return true;
      const raw = look.text.slice(entry.value.offset, end(entry.value));
      return entry.intact && (this.#raw.get(entry.key) === raw || parsesAs(entry.key, raw));
    });
  }

  /**
   * One value's new text as token edits -- or, failing that, the whole value
   * -- and the text it will have after them.
   */
  #changes(text: string, span: Span, json: string): { edits: Edit[]; after: string } {
    const slice = text.slice(span.offset, end(span));
    let edits: Edit[] | undefined;
    try {
      // Entries added or removed inside the record: written entry by entry (`structuralEdits`).
      const next = JSON.parse(json) as unknown;
      if (hasEntryChanges(JSON.parse(slice), next)) {
        const root = project(slice, "json").root;
        edits = root && structuralEdits(slice, root, next, false)?.map((edit) => ({ ...edit, offset: edit.offset + span.offset }));
      }
    } catch {
      edits = undefined;
    }
    edits ??= tokenEdits(text, span, json, "text");
    if (edits !== undefined) {
      const after = applyEdits(
        slice,
        edits.map((edit) => ({ ...edit, offset: edit.offset - span.offset })),
      );
      try {
        if (JSON.stringify(JSON.parse(after)) === json) return { edits, after };
      } catch {
        /* falls through to replacing it whole */
      }
    }
    return { edits: [{ offset: span.offset, length: span.length, content: json }], after: json };
  }

  /** What changed since the last read, now in `#current`. */
  #read(look: Look): Change<T> {
    const putRecords: T[] = [];
    const removedIds: string[] = [];
    const heldIds: string[] = [];
    const records = look.shape?.records;
    if (look.status === "board" && records) {
      const seenIds = new Set<string>();
      for (const entry of records.entries) {
        seenIds.add(entry.key);
        if (!entry.intact) {
          heldIds.push(entry.key);
          continue;
        }
        const raw = look.text.slice(entry.value.offset, end(entry.value));
        if (this.#raw.get(entry.key) === raw) continue;
        let value: unknown;
        try {
          value = JSON.parse(raw);
        } catch {
          heldIds.push(entry.key);
          continue;
        }
        if (!isRecordFor(entry.key, value)) {
          heldIds.push(entry.key);
          continue;
        }
        this.#raw.set(entry.key, raw);
        if (!same(this.#current.get(entry.key), value)) {
          this.#current.set(entry.key, value as T);
          putRecords.push(value as T);
        }
      }
      if (records.sound)
        for (const id of [...this.#current.keys()])
          if (!seenIds.has(id)) {
            this.#current.delete(id);
            this.#raw.delete(id);
            removedIds.push(id);
          }
    }
    this.#announce(look, heldIds);
    return { putRecords, removedIds };
  }

  #announce(look: Look, heldIds: string[]) {
    const problems: Problem[] = [...(look.projection?.problems ?? look.shape?.problems ?? [])];
    if (problems.length === 0 && heldIds.length > 0) {
      // One held record's own problems, to say where to look.
      const entry = look.shape?.records?.entries.find((one) => one.key === heldIds[0]);
      if (entry) {
        const before = look.text.slice(0, entry.value.offset).split("\n").length - 1;
        const slice = look.text.slice(entry.value.offset, end(entry.value));
        const own = project(slice, "json").problems;
        problems.push(
          ...(own.length > 0 ? own : [{ offset: 0, length: slice.length, line: 1, message: "this is not a record" }]).map(
            (one) => ({ ...one, offset: one.offset + entry.value.offset, line: one.line + before }),
          ),
        );
      }
    }
    const next: Reading = { status: look.status, problems, heldIds: heldIds };
    const before = this.#reading;
    this.#reading = next;
    if (
      before.status !== next.status ||
      before.heldIds.join("\n") !== next.heldIds.join("\n") ||
      JSON.stringify(before.problems) !== JSON.stringify(next.problems)
    )
      for (const reader of this.#readers) reader(next);
  }

  /**
   * Settle every conflict there is to settle, the same way every client
   * does (`settling.ts`, with this board's records lent to it). True if
   * anything was written.
   */
  #settle(look: Look): boolean {
    return settle(look, {
      text: this.text,
      raw: this.#raw,
      crossings: this.#crossings,
      origin: this.#settlementOrigin,
      onWrite: () => this.options.onWrite?.(),
    });
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure, Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  addsAndRemoves,
  addedAndMovedBetweenRemoved,
  addedBesideLeftovers,
  draggedThenNeighborRemoved,
  bothAdds,
  comingBackSoak,
  dragIsTwoTokens,
  dropEarlierCopy,
  everyPair,
  halfDone,
  hearsTheText,
  holdsWhatIsBroken,
  keepsHandFormatting,
  labelsMerge,
  mendMissingCommas,
  removeWinsOverChange,
  roundTrip,
  sameValueAtOnce,
  soak,
  startTwice,
  strokeAppends,
  threeOnOneValue, escapes, mathHoldsUp, stepsTogether, tutorFixesWhileTyping, writeBeforeRead, lineTogether, changeUnseen, moveUnseen, commasByLine, openBeforeRead, ownPointsHold } from "./text-records.harness";

declare namespace TextRecords {
  /** a new board: one record per line, document first, and another copy reads every record back */
  export type RoundTrip = Expect<
    Invoke<typeof roundTrip, []>,
    "=",
    { lines: 11; sortedKeys: ["document:document", "page:page", "shape:a", "shape:m", "shape:z"]; readBack: 5; scans: true }
  >;

  /** dragging a shape writes its two numbers and nothing else */
  export type Drag = Expect<Invoke<typeof dragIsTwoTokens, []>, "=", { insertions: ["31.5", "40.25"]; record: 31.5 }>;

  /** a stroke being drawn appends its new point, and the stroke so far is not written again */
  export type Stroke = Expect<Invoke<typeof strokeAppends, []>, "=", { removedText: ""; insertedText: ',{"x":3,"y":4,"z":0.5}' }>;

  /** records added where they sort and removed with their commas -- several at once, the last ones too */
  export type Entries = Table<
    typeof addsAndRemoves,
    [
      [args: [add: ["k2", "a"], remove: ["f", "p"]], expected: { shapes: "a c k k2"; clean: true }],
      [args: [add: ["x"], remove: ["c", "f", "k", "p"]], expected: { shapes: "x"; clean: true }],
      [args: [add: [], remove: ["k", "p"]], expected: { shapes: "c f"; clean: true }],
      [args: [add: ["z"], remove: ["p"]], expected: { shapes: "c f k z"; clean: true }],
      [args: [add: ["b"], remove: ["c"]], expected: { shapes: "b f k p"; clean: true }],
    ]
  >;

  /** typing in the text reaches the board as the one record it changed */
  export type Hears = Expect<Invoke<typeof hearsTheText, []>, "=", [{ putRecords: ["shape:m red"]; removedIds: [] }]>;

  /**
   * text that does not parse holds what it touches: shown as it was, not
   * written over, nothing removed while the list itself is broken -- and let
   * go once it is fixed
   */
  export type HeldRecords = Expect<
    Invoke<typeof holdsWhatIsBroken, []>,
    "=",
    {
      heldIds: ["shape:m"];
      line: 7;
      refusedIds: ["shape:m"];
      stillThere: 5;
      whenTheListBreaks: { status: "board"; count: 5; removals: 0 };
      heldAfterFix: 0;
    }
  >;

  /** a record laid out by hand keeps its layout when the board changes it */
  export type Formatting = Expect<Invoke<typeof keepsHandFormatting, []>, "=", { stillPretty: true; onlyTheNumber: true }>;

  /** two people move one shape at once: both end on the higher client's place */
  export type SameValue = Expect<Invoke<typeof sameValueAtOnce, []>, "=", { same: true; x: [222, 222]; text: 222 }>;

  /** one removes a shape while another changes it: gone for both, and the file clean */
  export type RemoveWins = Expect<Invoke<typeof removeWinsOverChange, []>, "=", { same: true; clean: true; shapes: [true, true] }>;

  /** two people add shapes in the same place at once: both stay */
  export type BothAdds = Expect<Invoke<typeof bothAdds, []>, "=", { same: true; clean: true; count: [7, 7] }>;

  /** two shapes with no comma between them get one from whoever has the board open, and the board can be drawn on again */
  export type MissingCommas = Table<
    typeof mendMissingCommas,
    [
      [args: [between: "on one line", people: 1], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z" }],
      [args: [between: "on one line", people: 3], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z" }],
      [args: [between: "on two lines", people: 1], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z" }],
      [args: [between: "on two lines", people: 3], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z" }],
    ]
  >;

  /** a shape that is there twice is there once again, as everybody saw it, and the board can be drawn on again */
  export type SaidTwice = Table<
    typeof dropEarlierCopy,
    [
      [args: [people: 1], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z"; x: [30] }],
      [args: [people: 3], expected: { same: true; clean: true; refusedIds: []; shapes: "a m new z"; x: [30, 30, 30] }],
    ]
  >;

  /** a shape added next to what is left of a removed one stays: only the leftovers go */
  export type AddedBesideLeftovers = Expect<Invoke<typeof addedBesideLeftovers, []>, "=", "a m2">;

  /** a shape two people dragged at once keeps its place when the shape after it is dragged and removed at once */
  export type DraggedThenNeighborRemoved = Table<
    typeof draggedThenNeighborRemoved,
    [
      [args: [0], expected: { shapes: "a z"; isWhereItWas: true }],
      [args: [1], expected: { shapes: "a z"; isWhereItWas: true }],
    ]
  >;

  /**
   * what one person begins in the text beside the board and leaves, just after
   * two typed in one label of another shape and ten minutes later: no board
   * takes it out, or writes the shape again as it was
   */
  export type HalfDone = Configure<{ timeout: 30_000 }, Table<
    typeof halfDone,
    [
      [args: ["a number to type again", minutes: 0], expected: ""],
      [args: ["a number to type again", minutes: 10], expected: ""],
      [args: ["an id to type again", minutes: 0], expected: ""],
      [args: ["an id to type again", minutes: 10], expected: ""],
      [args: ["a new shape", minutes: 0], expected: ""],
      [args: ["a new shape", minutes: 10], expected: ""],
    ]
  >>;

  /** a shape added and moved while both its neighbors are removed stays, where it was moved to */
  export type AddedAndMoved = Expect<Invoke<typeof addedAndMovedBetweenRemoved, []>, "=", { shapes: "a m2"; x: 517 }>;

  /** two people start the same empty board at once: one board */
  export type DoubleStart = Expect<
    Invoke<typeof startTwice, []>,
    "=",
    { same: true; clean: true; shapes: ["shape:first-1"] }
  >;

  /**
   * two people typing into one label at once keep both their typing --
   * text, merged a character at a time -- while two recoloring it at once
   * leave one color: atomic, the higher client's
   */
  export type Labels = Expect<
    Invoke<typeof labelsMerge, []>,
    "=",
    { same: true; keystroke: " world"; label: "oh hello world"; color: "blue"; boardLabel: "oh hello world" }
  >;

  /** a change made to a value that then lost goes with it */
  export type EditOnLostValue = Expect<Invoke<typeof threeOnOneValue, []>, "=", { same: true; clean: true; meta: { note: "from b" } }>;

  /** every pair of things two people can do at once, to one record and to its neighbors, ends on one clean board */
  export type EveryPair = Expect<Invoke<typeof everyPair, []>, "=", { tried: 225; bad: [] }>;

  /**
   * two students at once in one worked-steps shape, each doing one thing:
   * typing into one line keeps both, typing into a line somebody removes
   * goes with it, two adding at one place keep both (in the same order
   * everywhere), two moving one line move it once, and two moves that
   * cross each leave a valid order
   */
  export type Steps = Table<
    typeof stepsTogether,
    [
      [args: ["type s1 0", "type s1 0"], expected: { same: true; clean: true; steps: ["+0+02x + 3 = 7 | ", "2x = 4 | subtract 3", "x = 2 | divide by 2"] }],
      [args: ["why s2", "why s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "2x = 4 | so so subtract 3", "x = 2 | divide by 2"] }],
      [args: ["remove s2", "type s2 2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["type s2 2", "remove s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["add s1", "add s1"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "new | ", "new | ", "2x = 4 | subtract 3", "x = 2 | divide by 2"] }],
      [args: ["add s2", "remove s2"], expected: { same: true; clean: true; steps: ["2x + 3 = 7 | ", "new | ", "x = 2 | divide by 2"] }],
      [args: ["up s2", "up s2"], expected: { same: true; clean: true; steps: ["2x = 4 | subtract 3", "2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["up s2", "type s2 2"], expected: { same: true; clean: true; steps: ["2x+0 = 4 | subtract 3", "2x + 3 = 7 | ", "x = 2 | divide by 2"] }],
      [args: ["up s3", "down s1"], expected: { same: true; clean: true; steps: ["x = 2 | divide by 2", "2x = 4 | subtract 3", "2x + 3 = 7 | "] }],
    ]
  >;

  /**
   * somebody's typing has reached this client's text but not been read
   * when this client types: both kept, and a value set meanwhile too
   */
  export type BeforeRead = Expect<
    Invoke<typeof writeBeforeRead, []>,
    "=",
    { same: true; steps: ["y2x + 3 = 7 | ", "2x = 4 | BBsubtract 3aa", "x = 2 | divide by 2"]; w: 555; store: "BBsubtract 3aa" }
  >;

  /**
   * two students at once on one number line's point: two drags leave one
   * place (the higher client's), a label typed by both keeps both, a drag
   * and a toggle both happen, removing beats changing, two adding add two
   */
  export type Line = Table<
    typeof lineTogether,
    [
      [args: ["drag 1", "drag 4"], expected: { same: true; clean: true; points: ["4o edge"] }],
      [args: ["label 1", "label 2"], expected: { same: true; clean: true; points: ["3o edge12"] }],
      [args: ["toggle", "drag 1"], expected: { same: true; clean: true; points: ["1• edge"] }],
      [args: ["toggle", "toggle"], expected: { same: true; clean: true; points: ["3• edge"] }],
      [args: ["remove", "drag 4"], expected: { same: true; clean: true; points: [] }],
      [args: ["add -1", "add -1"], expected: { same: true; clean: true; points: ["-1•", "-1•", "3o edge"] }],
    ]
  >;

  /**
   * a file read by its layout (`byLines`) is judged on what lies between
   * records: a comma after every record but the last, and no key twice
   */
  export type Commas = Table<
    typeof commasByLine,
    [
      [args: [['"a": {"id":"a"},', '"b": {"id":"b"}']], expected: { sound: true; problems: [] }],
      [args: [['"a": {"id":"a"}', '"b": {"id":"b"}']], expected: { sound: false; problems: ["4: a comma is missing"] }],
      [args: [['"a": {"id":"a"},', '"b": {"id":"b"},']], expected: { sound: false; problems: ["5: there is a comma after the last record"] }],
      [args: [['"a": {"id":"a"},', '"a": {"id":"a"}']], expected: { sound: false; problems: ['5: "a" is here twice'] }],
    ]
  >;

  /** the tutor fixes a line while the student types its reason: both kept */
  export type TutorFix = Expect<
    Invoke<typeof tutorFixesWhileTyping, []>,
    "=",
    { same: true; steps: ["2x + 3 = 7 | ", "2x = 4 | minus 3", "x = 2 | "] }
  >;

  /**
   * THE GROUP: three to six students in worked steps and a number line for
   * forty rounds -- typing (backslashes and quotes too), erasing, adding,
   * removing and moving lines, dragging and adding points, drawing
   * intervals -- hearing each other at random. Nothing diverges or breaks,
   * and every character typed is accounted for: kept, erased by somebody,
   * or gone with a line somebody removed. None lost.
   */
  export type MathGroup = Configure<
    { timeout: 120_000 },
    Expect<Invoke<typeof mathHoldsUp, [seeds: 24, rounds: 40]>, "=", { failedSeeds: []; lost: 0; misplaced: 0; typedSome: true }>
  >;

  /** a point changed by two people who never saw each other's change, one of them over a third's: one value, not `-2-1` or `truefalse` */
  export type UnseenChanges = Table<
    typeof changeUnseen,
    [
      [args: [field: "x", values: [-3, -2, -1]], expected: { same: true; clean: true; x: -1; open: true }],
      [args: [field: "x", values: [4, -2, 1]], expected: { same: true; clean: true; x: 1; open: true }],
      [args: [field: "open", values: [false, true, false]], expected: { same: true; clean: true; x: 3; open: false }],
    ]
  >;

  /** a step moved by two people who never saw each other's move: one place, not `"J""9"` -- and typing in another step kept */
  export type UnseenMoves = Expect<Invoke<typeof moveUnseen, []>, "=", { same: true; clean: true; steps: ["2x = 4", "y2x + 3 = 7", "x = 2"] }>;

  /**
   * A change made while two others' have met in the text and not been
   * settled is kept: refused, it was put back, with nothing to say so. An
   * empty `{}` is where they meet with no comma between them; a new line's
   * points are never quite empty, and parse throughout.
   */
  export type BeforeSettled = [
    Expect<Invoke<typeof openBeforeRead, [points: {}]>, "=", { parsed: false; same: true; points: ["open", "closed"] }>,
    Expect<Invoke<typeof openBeforeRead, []>, "=", { parsed: true; same: true; points: ["open", "closed"] }>,
  ];

  /** what nobody else touched is as its owner left it, and no change was turned away */
  export type OwnPoints = Configure<{ timeout: 60_000 }, Expect<Invoke<typeof ownPointsHold, [seeds: 60, rounds: 40]>, "=", { undone: []; refused: 0 }>>;

  /** two to six people doing anything at once for forty rounds, hearing each other at random */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 30_000 }, Expect<Invoke<typeof soak, [seeds: 8, rounds: 40]>, "=", []>>;

  /** a class drawing on one board, each away now and then and coming back with a lot: no shape goes that nobody removed */
  export type ComingBack = Configure<{ timeout: 60_000 }, Expect<Invoke<typeof comingBackSoak, [seeds: 4, people: 3]>, "=", { drewEnough: true; failures: [] }>>;
}

declare namespace JsonTextEdit {
  /** an edit of JSON text never starts or ends inside an escape: `\"` is replaced whole, and typing next to one keeps it */
  export type Escapes = Expect<
    Invoke<typeof escapes, []>,
    "=",
    [
      { edit: { offset: 2; length: 2; content: "\\\\" }; whole: true },
      { edit: { offset: 9; length: 0; content: '\\"' }; whole: true },
      { edit: { offset: 4; length: 0; content: "\\n" }; whole: true },
      { edit: { offset: 2; length: 0; content: "é" }; whole: true },
    ]
  >;
}
