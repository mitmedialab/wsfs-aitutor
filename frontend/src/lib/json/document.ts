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
 *
 * The class is here; what it is made of is beside it, and re-exported from
 * here as it always was: `paths.ts` (a path, and an item of a keyed list
 * found again by id), `rebase.ts` (a keystroke on what was seen, made on
 * what is there now), `format-judge.ts` (how a format's text is settled),
 * `list-repairs.ts` (what people at once leave in a keyed list, put right),
 * and `plain.ts` (`layout`, `PLAIN_FORMAT`, `describeJson`).
 */
import * as Y from "yjs";

import { compile, jsonTextEdit, type Action, type Edit } from "./compile";
import { project, valueOf, walk, type Json, type Node, type Projection, type Segment } from "./parse";
import { Settler, type Policy } from "./settle";
import { undoerFor, write } from "./shared";
import { Moves } from "./moves";
import { StructuredEditor, type Outcome } from "./structured";
import { follow, followIndex, idAt, nodeAt, parsePath, pathText, pin, unpin, type PathLike, type PinnedPath } from "./paths";
import { rebase } from "./rebase";
import { formatJudge } from "./format-judge";
import { listRewrite, missingValue, missingSeparators } from "./list-repairs";
import { layout } from "./plain";

export { parsePath, pathText, nodeAt, type PathLike } from "./paths";
export { rebase } from "./rebase";
export { formatJudge } from "./format-judge";
export { isBalanced, laterCopies, listDebris, missingSeparators, strayCommas } from "./list-repairs";
export { describeJson, layout, PLAIN_FORMAT } from "./plain";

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
  keyedLists?: Segment[][];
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

/** Where an item this client moved is, to find it again (`Moves`); and where it was found. */
type Place = { list: PinnedPath; id: string };
type FoundItem = { node: Node; path: Segment[] };

/** How a {@link JsonDocument} writes, settles and repairs. */
export type Options = {
  /** Settle the text here (default). False when something else already does -- a plain JSON file's panel. */
  settle?: boolean;
  /** Refuse every write, the tutor's included ("this file is read-only"), and settle nothing. */
  readonly?: boolean;
  /** Called after every write, so the file gets stored. */
  onWrite?: () => void;
  /** Default: a microtask. A view passes an animation frame. */
  schedule?: (callback: () => void) => void;
  /** How long a keyed list must sit broken, untouched, before `repair` writes it out again. Default 3 s. */
  repairAfter?: number;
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
 * // { ok: true, messages: ["set cards[0].back: done"] }; `value` follows once read
 */
export class JsonDocument<T> {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly format: Format<T>;
  readonly options: Options;
  readonly structuredEditor: StructuredEditor;
  /** The tutor's writes: undone on their own, apart from the person's. */
  readonly tutorOrigin = { tutor: Math.random().toString(36).slice(2) };
  /** Its own repairs: not undone by anybody, and not anybody's typing. */
  readonly #repairs = { repair: true };
  #tutorUndo: Y.UndoManager;
  #settler: Settler | undefined;
  #value: T;
  #listeners = new Set<() => void>();
  #unsubscribe: () => void;

  constructor(text: Y.Text, format: Format<T>, options: Options = {}) {
    this.text = text;
    this.format = format;
    this.options = options;
    this.structuredEditor = new StructuredEditor(text, {
      dialect: "json",
      readonly: options.readonly,
      onWrite: options.onWrite,
      schedule: options.schedule,
      settles: true,
      newFirst: true,
    });
    this.#value = this.#read();
    this.#tutorUndo = undoerFor(text, this.tutorOrigin);
    this.#tutorUndo.on("stack-item-added", () => this.#tell());
    this.#tutorUndo.on("stack-item-popped", () => this.#tell());
    if (!options.readonly && options.settle !== false)
      this.#settler = new Settler(text, {
        judge: (now) => formatJudge(now, format, text),
        onWrite: options.onWrite,
        schedule: options.schedule,
        repairs: [this.#repairs],
      });
    this.#moves = options.readonly
      ? undefined
      : new Moves<Place, FoundItem>(text, { find: this.#find, carry: this.#carry }, { settlerOrigin: () => this.#settler?.origin, onWrite: options.onWrite });
    this.#unsubscribe = this.structuredEditor.subscribe(() => {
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
    this.options.onWrite?.();
  }

  /**
   * Changes by path, one after another, each as the smallest edit there is;
   * a string the format calls text is typed rather than replaced, so a
   * person typing in it keeps their typing. What each did, in order.
   *
   * `lastRead`: the text these edits were worked out from -- what the tutor last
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
  edit(edits: DocEdit[], by: "person" | "tutor" = "person", lastRead?: string): { ok: boolean; messages: string[] } {
    const messages: string[] = [];
    let ok = true;
    const origin = by === "tutor" ? this.tutorOrigin : this.structuredEditor.origin;
    this.#origin = origin;
    const lastReadDoc = lastRead === undefined ? undefined : this.#openLastRead(lastRead);
    try {
      for (const one of edits) {
        const segments = parsePath(one.path ?? []);
        const path = lastReadDoc ? this.#follow(segments, lastReadDoc) : segments;
        let outcome: Outcome;
        if (path === undefined) outcome = { ok: false, why: "it was removed by somebody else since you read the file" };
        else
          switch (one.op) {
            case "set": {
              const node = this.node(path);
              const was = lastReadDoc?.node(segments);
              outcome =
                typeof one.value === "string" && node?.kind === "string" && this.format.policy.text?.(node.path, "string")
                  ? this.type(path, one.value, was?.kind === "string" ? (was.value as string) : undefined)
                  : this.set(path, one.value);
              break;
            }
            case "insert": {
              const list = this.node(path);
              const index = one.index ?? (lastReadDoc ? lastReadDoc.node(segments)?.children.length : undefined) ?? list?.children.length ?? 0;
              outcome = this.insert(path, lastReadDoc ? this.#followIndex(segments, path, index, lastReadDoc, "after") : index, one.value);
              break;
            }
            case "add":
              outcome = this.add(path, one.key, one.value);
              break;
            case "remove":
              outcome = this.remove(path);
              break;
            case "move": {
              const from = lastReadDoc ? this.#followIndex(segments, path, one.from, lastReadDoc, "at") : one.from;
              const to = lastReadDoc ? this.#followIndex(segments, path, one.to, lastReadDoc, "at") : one.to;
              outcome = from < 0 ? { ok: false, why: "it was removed by somebody else since you read the file" } : this.move(path, from, to);
              break;
            }
            default:
              outcome = { ok: false, why: `no such change: ${(one as { op?: string }).op}` };
          }
        // The text the editor means moves on with its own edits.
        if (outcome.ok) lastReadDoc?.edit([one]);
        messages.push(`${(one as { op?: string }).op} ${pathText(segments)}: ${outcome.ok ? "done" : outcome.why}`);
        ok &&= outcome.ok;
      }
    } finally {
      this.#origin = undefined;
      lastReadDoc?.destroy();
    }
    return { ok, messages };
  }

  /** `lastRead` as a document of this format, to read and edit apart from the shared one; nothing when it does not read cleanly. */
  #openLastRead(lastRead: string): JsonDocument<T> | undefined {
    const doc = new Y.Doc();
    const text = doc.getText("seen");
    text.insert(0, lastRead);
    const scratch = new JsonDocument(text, this.format, { settle: false, repairAfter: 1e9 });
    if (scratch.projection.root === undefined || scratch.projection.problems.length > 0) {
      scratch.destroy();
      return undefined;
    }
    return scratch;
  }

  /** A path as `lastReadDoc` reads it, in the text now: every keyed list's index found again by its item's id (`follow`). */
  #follow(segments: readonly Segment[], lastReadDoc: JsonDocument<T>): Segment[] | undefined {
    return follow(segments, this.format.keyedLists, (path) => lastReadDoc.node(path), (path) => this.node(path));
  }

  /** An index into a list as `lastReadDoc` reads it, in the list now (`followIndex`). */
  #followIndex(segments: readonly Segment[], path: readonly Segment[], index: number, lastReadDoc: JsonDocument<T>, how: "at" | "after"): number {
    return followIndex(segments, path, index, this.format.keyedLists, (at) => lastReadDoc.node(at), (at) => this.node(at), how);
  }

  /** Whose writes these are, while `edit` is working for somebody. */
  #origin: object | undefined;

  /** The document as the format reads it: what the text says, or what it last said when it did not parse. */
  get value(): T {
    return this.#value;
  }

  /**
   * The document as the text says it THIS MOMENT, for a view's gestures:
   * `value` is as it was last told, up to a frame ago. As it last was while
   * the text does not read cleanly, as `value` is.
   */
  get current(): T {
    return this.#read();
  }

  /** The text's tree as it is now, problems and all. */
  get projection(): Projection {
    return this.structuredEditor.state.projection;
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
    write(this.text, [{ offset: 0, length: 0, content: `${layout(this.format.empty() as Json)}\n` }], this.structuredEditor.origin);
    this.options.onWrite?.();
    return true;
  }

  /** The node at a path in the text as it is now. */
  node(path: readonly Segment[]): Node | undefined {
    return nodeAt(this.projection, path);
  }

  /**
   * Where the item `id` of a keyed list is in the text NOW, not where it was
   * when the document was last read: somebody may have moved, added or removed
   * items since, and while the text is broken the document reads as it was
   * before they did. Written to by an old place, a change goes into whichever
   * item is there now. Undefined when the text does not say.
   */
  placeOf(list: string, id: string): number | undefined {
    const items = this.node([list]);
    if (items?.kind !== "array") return undefined;
    const at = items.children.findIndex((_, index) => idAt(items, index) === id);
    // While the list is broken two things can have one path: only a place that leads back to this item.
    return at >= 0 && this.node([list, at])?.offset === items.children[at].offset ? at : undefined;
  }

  /** Carry out one structured action as the smallest text edit (`compile.ts`), or say why not. */
  apply(action: Action): Outcome {
    if (this.#origin === undefined || this.#origin === this.structuredEditor.origin) return this.structuredEditor.apply(action);
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const compilation = compile(this.text.toString(), action, "json");
    if (!compilation.ok) return compilation;
    write(this.text, compilation.edits, this.#origin, { newFirst: true });
    this.options.onWrite?.();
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
    const removal = this.remove([...path, from]);
    if (!removal.ok) return removal;
    const insertion = this.insert(path, to, value);
    if (insertion.ok && old) this.#moves?.watch(old);
    return insertion;
  }

  /**
   * A string the format calls text, changed to `next`: written as the
   * characters that changed, so somebody typing in it at the same time keeps
   * their typing. A string the format does not call text is replaced whole.
   * Give `base`, what the person's box showed before the keystroke, and the
   * keystroke is made on what the file says now (`rebase`).
   */
  type(path: readonly Segment[], newText: string, base?: string): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const node = this.node(path);
    if (node?.kind !== "string") return { ok: false, why: `${pathText(path)} is not text` };
    // What the person did to what they saw, done to what is there now -- never undoing what they did not see.
    const next = base === undefined ? newText : rebase(base, newText, node.value as string);
    const raw = this.text.toString().slice(node.offset, node.offset + node.length);
    const before = JSON.stringify(node.value);
    // Written some other way (escapes of its own): replaced whole rather than diffed wrongly.
    if (raw !== before || !this.format.policy.text?.(node.path, "string")) return this.set(path, next);
    if (node.value === next) return { ok: true };
    const edit = jsonTextEdit(node.offset, before, JSON.stringify(next));
    write(this.text, [edit], this.#origin ?? this.structuredEditor.origin);
    this.options.onWrite?.();
    return { ok: true };
  }

  /** Typing that was going on in an item this client moved, carried into where it went (`moves.ts`). */
  readonly #moves: Moves<Place, FoundItem> | undefined;

  /** The item about to be moved, remembered for `Moves`. */
  #remember(path: readonly Segment[], list: Node, from: number) {
    if (this.#moves === undefined) return undefined;
    const pinnedPath = pin(path, this.projection, this.format.keyedLists);
    const id = idAt(list, from);
    if (!pinnedPath || id === undefined) return undefined;
    return this.#moves.remember({ list: pinnedPath, id }, list.children[from]);
  }

  /** Where an item this client moved is now: its one copy, or `wait` while there are two. */
  #find = (projection: Projection, place: Place): FoundItem | "wait" => {
    const list = unpin(place.list, projection);
    if (list === undefined || list === "ambiguous") return "wait";
    const listNode = nodeAt(projection, list);
    const index = (listNode?.children ?? []).flatMap((_, n) => (idAt(listNode, n) === place.id ? [n] : []));
    if (!listNode || index.length !== 1) return "wait";
    return { node: listNode.children[index[0]], path: [...list, index[0]] };
  };

  /** Each text field the typing changed, changed the same way where the item is now. */
  #carry = (before: Projection, after: Projection, projection: Projection, target: FoundItem): Edit[] => {
    const edits: Edit[] = [];
    for (const node of walk(before.root)) {
      const there = node.kind === "string" ? nodeAt(after, node.path) : undefined;
      if (there?.kind !== "string" || there.value === node.value) continue;
      const field = nodeAt(projection, [...target.path, ...node.path]);
      if (field?.kind !== "string" || !field.intact || !this.format.policy.text?.(field.path, "string")) continue;
      const raw = JSON.stringify(field.value);
      if (projection.text.slice(field.offset, field.offset + field.length) !== raw) continue;
      const value = rebase(node.value as string, there.value as string, field.value as string);
      if (value !== field.value) edits.push(jsonTextEdit(field.offset, raw, JSON.stringify(value)));
    }
    return edits;
  };

  /** Take back this editor's last write, and nobody else's. */
  undo(): Outcome {
    return this.structuredEditor.undo();
  }

  /** Make again what `undo` took back. */
  redo(): Outcome {
    return this.structuredEditor.redo();
  }

  /** Settle now rather than when scheduled. */
  flush() {
    this.#settler?.flush();
    this.#separate();
    this.#value = this.#read();
  }

  /**
   * Two whole items of a keyed list with no comma between them get one: an
   * insertion, so not part of settling (which only deletes) -- but the same
   * one every client makes, and two of them made at once are two commas
   * between whole items, which settling takes back to one.
   */
  #separate() {
    if (this.#settler === undefined || !this.#settler.crossings.any || !this.format.keyedLists?.length) return;
    const text = this.text.toString();
    const at = missingSeparators(text, project(text, "json"), this.format.keyedLists);
    if (at.length === 0) return;
    write(this.text, at.map((offset) => ({ offset, length: 0, content: "," })), this.#repairs);
    this.options.onWrite?.();
  }

  /** The last resort's wait: cleared by any change, so it fires only once the text has been left alone. */
  #quiet: ReturnType<typeof setTimeout> | undefined;

  #scheduleRepair() {
    if (this.options.readonly || this.options.settle === false || !this.format.keyedLists?.length) return;
    clearTimeout(this.#quiet);
    if (this.projection.problems.length === 0) return;
    const textBefore = this.text.toString();
    // Quiet, and a moment more of this client's own: see `NotebookText`'s -- clients repairing at once delete more between them than any one meant to.
    const after = this.options.repairAfter ?? 3000;
    this.#quiet = setTimeout(() => {
      if (this.text.toString() === textBefore) this.repair();
    }, after + Math.random() * after);
  }

  /**
   * THE LAST RESORT, as a notebook has: a keyed list that is still broken
   * after every rule has had its say, with more than one person's edits in
   * it -- pieces of tracks moved and removed at once, stitched together, which
   * no deletion can take apart -- is written out whole again as this client
   * last read it (`listRewrite`, in `list-repairs.ts`). Only when the text
   * has been left alone (`repairAfter`), so
   * somebody half-way through typing in the text is never written over; only
   * where something crossed (`Crossings`) and there are signs of people at once
   * (insertions that collided, forked, or were stranded), so a person's own unfinished edit is never
   * taken for damage. Clients doing this at once write different lists in
   * the same place: one collision of two whole values, settled like any
   * other. A field left with no value gets its last one back the same way
   * (`missingValue`). True if it wrote.
   */
  repair(): boolean {
    if (this.#settler === undefined || !this.#settler.crossings.any || !this.format.keyedLists?.length) return false;
    const text = this.text.toString();
    const projection = project(text, "json");
    if (projection.problems.length === 0) return false;
    const lastGood = this.structuredEditor.state.lastGood;
    if (!lastGood || lastGood.problems.length > 0) return false;
    const rewrite = missingValue(this.text, text, lastGood) ?? listRewrite(this.text, text, projection, lastGood, this.format.keyedLists);
    if (rewrite === undefined) return false;
    this.text.doc!.transact(() => {
      this.text.insert(rewrite.offset, rewrite.json);
      this.text.delete(rewrite.offset + rewrite.json.length, rewrite.length);
    }, this.#repairs);
    this.options.onWrite?.();
    return true;
  }

  /** Stop watching, settling and repairing the text. */
  destroy() {
    clearTimeout(this.#quiet);
    this.#moves?.destroy();
    this.#unsubscribe();
    this.#tutorUndo.destroy();
    this.#settler?.destroy();
    this.structuredEditor.destroy();
    this.#listeners.clear();
  }

  #read(): T {
    const state = this.structuredEditor.state;
    const projection = state.projection.root !== undefined && state.projection.problems.length === 0 ? state.projection : state.lastGood;
    const root = projection?.root;
    return this.format.read(root ? valueOf(root) : undefined);
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { batch, bothMove, staleBatch, staleTutor, tutorAndPerson, tutorOnRemoved, typeWhileMoving } from "./document.harness";

declare namespace JsonDocument {
  /**
   * the tutor rewrites a card's back while the person types at its end:
   * both are kept; the person's undo takes back only their typing, and
   * "undo the tutor's change" only the tutor's
   */
  export type TutorAndPerson = Expect<
    Invoke<typeof tutorAndPerson, []>,
    "=",
    {
      outcome: { ok: true; messages: ["set cards[1].back: done"] };
      mergedBack: "Inside the nucleus (in eukaryotes)";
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
      outcome: { ok: true; messages: ["set cards[1].back: done", "set cards[0].front: done"] };
      cards: ["n: New / ", "a: What does a mitochondrion make? / Makes ATP", "b: What holds the DNA? / Inside the nucleus (in eukaryotes)"];
    }
  >;

  /**
   * typing in a card while somebody else moves it is in the card where it
   * went -- carried there by the mover -- and only once
   */
  export type KeystrokesDuringMove = Table<
    typeof typeWhileMoving,
    [
      [args: [], expected: { hasMoved: true; cards: ["b: The nucleus (in eukaryotes) / Not the cytoplasm", "a: Makes ATP / "]; same: true }],
      /** heard a keystroke at a time, as over a network: each carried over after the ones before it */
      [
        args: [back: ["The nucleus!", "The nucleus!!", "The nucleus!!!"], hint: "b", apart: true],
        expected: { hasMoved: true; cards: ["b: The nucleus!!! / b", "a: Makes ATP / "]; same: true },
      ],
      [
        args: [back: ["The nuclei", "The nucleiX"], hint: "a", apart: true],
        expected: { hasMoved: true; cards: ["b: The nucleusiX / a", "a: Makes ATP / "]; same: true },
      ],
      /**
       * quotes and backslashes: typed into the old copy they stand outside any
       * item as `\"`, which breaks the list for the parse until they are out
       */
      [
        args: [back: ["The nucleus\n", 'The nucleus\n"', 'The nucleus\n"丫', 'The nucleus\n"丫"'], hint: '"丫"', apart: false],
        expected: { hasMoved: true; cards: ['b: The nucleus\n"丫" / "丫"', "a: Makes ATP / "]; same: true },
      ],
      [
        args: [back: ["The nucleus\n", 'The nucleus\n"', 'The nucleus\n"丫', 'The nucleus\n"丫"'], hint: "\\", apart: true],
        expected: { hasMoved: true; cards: ['b: The nucleus\n"丫" / \\', "a: Makes ATP / "]; same: true },
      ],
    ]
  >;

  /** an edit to a card removed since the read is refused, and no other card is touched */
  export type TutorOnRemoved = Expect<
    Invoke<typeof tutorOnRemoved, []>,
    "=",
    { outcome: { ok: false; messages: ["set cards[0].back: it was removed by somebody else since you read the file"] }; backs: ["The nucleus"] }
  >;

  /** a batch from an old read moves on with itself: its own new card is index 0, and the old read's index 2 is still card b */
  export type StaleBatch = Expect<
    Invoke<typeof staleBatch, []>,
    "=",
    {
      outcome: { ok: true; messages: ["insert cards: done", "set cards[0].front: done", "set cards[2].back: done"] };
      cards: ["t: The tutor's / ", "a: What does a mitochondrion do? / Makes ATP", "p: Person's / ", "b: What holds the DNA? / The nucleus, inside a membrane"];
    }
  >;

  /** a batch of edits is done in order, each against what the last left; one that cannot be done is said, and the rest still are */
  export type Batch = Expect<
    Invoke<typeof batch, []>,
    "=",
    {
      outcome: {
        ok: false;
        messages: ["insert cards: done", "set cards[0].front: done", "remove cards[1]: done", "set cards[9].back: nothing at cards[9].back"];
      };
      fronts: ["What does a mitochondrion make?", "What makes proteins?"];
      by: ["", "tutor"];
      valid: true;
    }
  >;

  /** both move one card at once: moved once, the same on both */
  export type BothMove = Expect<Invoke<typeof bothMove, []>, "=", { ids: ["b,a", "b,a"]; same: true }>;
}
