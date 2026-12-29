/**
 * One structured editor's view of one shared JSON text.
 *
 * Holds nothing the text does not say. It reparses whenever the text changes
 * -- whoever changed it, Monaco or a structured editor here or anywhere else
 * -- and writes only by compiling an action into text edits. Plain TypeScript,
 * not Svelte: the component subscribes, and the tests drive it with real
 * `Y.Doc`s and nothing on screen.
 */
import type * as Y from "yjs";

import { compile, type Action, type Edit } from "./compile";
import { project, walk, type Dialect, type Node, type Projection } from "./parse";
import { worthShowing as matters } from "./settle";
import { History, type Outcome } from "./history";
import { conflictsIn, keepRun, orphansIn, seamsIn, type Conflict, type Run, type WriteOptions } from "./shared";

/** A conflict worth showing: one that broke something or made a value nobody wrote. */
export type ShownConflict = Conflict & {
  /**
   * `together`: two people inserted at the same place at once.
   * `glued`: one number is the remains of two, joined across a deletion.
   * `orphaned`: added inside something that was removed at the same time.
   */
  kind: "together" | "glued" | "orphaned";
  /** The node it landed in, if it landed in one. */
  node?: Node;
};

/** What a structured view shows: {@link StructuredEditor.state}. */
export type State = {
  /** The text's tree as it is now. */
  projection: Projection;
  /**
   * The last projection with no problems at all -- the design's "last good
   * tree" -- shown read-only when the text has no tree of its own (empty, or
   * nothing in it is a value). When the text has never been clean, the last
   * one that had any tree. Undefined until there has been one.
   */
  lastGood?: Projection;
  /** What two people did at once that is worth showing; empty where the text settles itself. */
  conflicts: ShownConflict[];
  /** Whether this editor has a write of its own to take back. */
  canUndo: boolean;
  canRedo: boolean;
};

export type { Outcome };

/** How a {@link StructuredEditor} reads, writes and tells. */
export type Options = {
  dialect: Dialect;
  /**
   * Called after every write this editor makes, so whatever stores the file
   * can do so. A write into the shared text is not a keystroke, and nothing
   * watching Monaco for keystrokes will see it.
   */
  onWrite?: () => void;
  /** Whether this editor may write at all. */
  readonly?: boolean;
  /**
   * When to tell subscribers the text changed. Default: a microtask. The
   * component passes an animation frame, so a burst of typing in Monaco
   * costs one reparse per frame rather than one per keystroke -- reparsing
   * a large file with a long history is around ten milliseconds.
   */
  schedule?: (callback: () => void) => void;
  /**
   * Whether the document settles its own conflicts -- a `Settler` is on it,
   * on every client (`settle.ts`). Then there is nothing to put in front of
   * a person: what would be shown is gone by the next frame.
   */
  settles?: boolean;
  /** Type a new value before deleting the one it replaces: see {@link write}. */
  newFirst?: boolean;
};

/**
 * Which conflicts to put in front of a person: one that broke something or
 * made a value nobody wrote. Lives with the settling rules (`settle.ts`),
 * which ask the same question.
 */
export const worthShowing = (projection: Projection, conflict: Conflict): ShownConflict | undefined => {
  const match = matters(projection, conflict);
  return match && { ...match, kind: "together" };
};

/**
 * One structured editor of one shared JSON text: read `state`, `subscribe`
 * to hear it change, act through `apply`, `undo` and `redo`. See the top of
 * this file.
 */
export class StructuredEditor {
  /** The file's shared text: the one truth. */
  readonly text: Y.Text;
  readonly options: Options;
  /** What this editor wrote, which its undo takes back, and nothing else. */
  readonly history: History;

  #state: State;
  /** The text has changed since `#state` was computed. */
  #stale = false;
  #scheduled = false;
  #listeners = new Set<(state: State) => void>();
  #observe = () => this.#noteChange();

  constructor(text: Y.Text, options: Options) {
    this.text = text;
    this.options = options;
    this.history = this.openHistory("person");
    this.#state = this.#compute(undefined);
    text.observe(this.#observe);
  }

  /** Computed when read, so it is never behind the text however it is asked for. */
  get state(): State {
    if (this.#stale) {
      this.#stale = false;
      this.#state = this.#compute(this.#state);
    }
    return this.#state;
  }

  /** Called now with the current state, and again whenever it changes. */
  subscribe(listener: (state: State) => void): () => void {
    this.#listeners.add(listener);
    listener(this.state);
    return () => this.#listeners.delete(listener);
  }

  /** What somebody writes in this text, to be taken back apart from what others do. */
  openHistory(whose: string): History {
    return new History(this.text, { history: whose }, () => this.state.projection, { newFirst: this.options.newFirst });
  }

  /** Do what a person asked, or whoever's `history` it is, if it can be done without breaking anything. */
  apply(action: Action, history = this.history): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const compilation = compile(this.text.toString(), action, this.options.dialect);
    if (!compilation.ok) return compilation;
    return this.write(compilation.edits, history);
  }

  /**
   * Settle a conflict by keeping one person's version.
   *
   * Only ever done because somebody chose to. A repair every client made on
   * its own would be made once per client -- two people each deleting the
   * other's run deletes both.
   */
  resolve(conflict: Conflict, keptRun: Run): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const now = this.#conflicts(this.state.projection).find(
      (one) => one.offset === conflict.offset && one.length === conflict.length,
    );
    const run = now?.runs.find((one) => one.client === keptRun.client && one.text === keptRun.text);
    if (now === undefined || run === undefined)
      return { ok: false, why: "that has already been settled" };
    /**
     * An orphan has one run, and keeping it means typing it again where it
     * stands: a fresh insertion between live neighbors, which nothing will
     * call an orphan. Everything else keeps one run by dropping the others.
     */
    const edits =
      now.runs.length === 1
        ? run.pieces.map(({ offset, length }) => ({ offset, length, content: this.text.toString().slice(offset, offset + length) }))
        : keepRun(now, run);
    return this.write(edits, this.history, { newFirst: false });
  }

  /** Drop every run of a conflict -- what "remove it" means for an orphaned entry. */
  discard(conflict: Conflict): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    const now = this.#conflicts(this.state.projection).find(
      (one) => one.offset === conflict.offset && one.length === conflict.length,
    );
    if (now === undefined) return { ok: false, why: "that has already been settled" };
    return this.write(now.runs.flatMap((run) => run.pieces.map(({ offset, length }) => ({ offset, length, content: "" }))));
  }

  /** Start an empty file off as an object or a list -- the one write with no node to aim at. */
  begin(kind: "object" | "array"): Outcome {
    if (this.options.readonly) return { ok: false, why: "this file is read-only" };
    if (this.text.toString().trim() !== "") return { ok: false, why: "the file is not empty" };
    return this.write([{ offset: 0, length: this.text.length, content: kind === "object" ? "{}" : "[]" }]);
  }

  /** Make `edits` as one step of `history`, and have the file stored. For what has been tried already. */
  write(edits: Edit[], history = this.history, options?: WriteOptions): Outcome {
    history.write(edits, options);
    this.options.onWrite?.();
    return { ok: true };
  }

  /** Take back the last step of this editor's, or of another `history` of this text. */
  undo(history = this.history): Outcome {
    return this.#told(this.options.readonly ? { ok: false, why: "nothing to undo" } : history.undo());
  }

  redo(): Outcome {
    return this.#told(this.options.readonly ? { ok: false, why: "nothing to redo" } : this.history.redo());
  }

  /** A step that couldn't be taken back wrote nothing, and is forgotten. */
  #told(outcome: Outcome): Outcome {
    if (outcome.ok) this.options.onWrite?.();
    else this.#noteChange();
    return outcome;
  }

  destroy() {
    this.text.unobserve(this.#observe);
    this.#listeners.clear();
  }

  #compute(previous: State | undefined): State {
    const projection = project(this.text.toString(), this.options.dialect);
    const clean = projection.root !== undefined && projection.problems.length === 0;
    const lastGood = clean
      ? projection
      : (previous?.lastGood ?? (projection.root !== undefined ? projection : undefined));
    const conflicts = this.#conflicts(projection);
    return {
      projection,
      lastGood,
      conflicts,
      canUndo: this.history.canUndo,
      canRedo: this.history.canRedo,
    };
  }

  /**
   * Both kinds: concurrent insertions worth showing, and tokens glued across
   * a deletion -- the second only where the first did not already say so.
   */
  #conflicts(projection: Projection): ShownConflict[] {
    if (this.options.settles) return [];
    const shownConflicts = conflictsIn(this.text)
      .map((conflict) => worthShowing(projection, conflict))
      .filter((one): one is ShownConflict => one !== undefined);
    const tokens: { span: { offset: number; length: number }; node: Node }[] = [];
    for (const node of walk(projection.root)) {
      if (node.kind === "number") tokens.push({ span: node, node });
    }
    for (const seam of seamsIn(this.text, tokens.map((token) => token.span))) {
      const covered = shownConflicts.some(
        (one) => one.offset < seam.offset + seam.length && seam.offset < one.offset + one.length,
      );
      if (covered) continue;
      const node = tokens.find((token) => token.span.offset === seam.offset)?.node;
      shownConflicts.push({ ...seam, kind: "glued", node });
    }
    for (const orphan of orphansIn(this.text)) {
      const covered = shownConflicts.some(
        (one) => one.offset < orphan.offset + orphan.length && orphan.offset < one.offset + one.length,
      );
      if (covered) continue;
      let node: Node | undefined;
      for (const candidate of walk(projection.root)) {
        const span = candidate.property ?? candidate;
        if (span.offset <= orphan.offset && orphan.offset < span.offset + span.length) node = candidate;
      }
      shownConflicts.push({ ...orphan, kind: "orphaned", node });
    }
    return shownConflicts.sort((a, b) => a.offset - b.offset);
  }

  #noteChange() {
    this.#stale = true;
    if (this.#scheduled || this.#listeners.size === 0) return;
    this.#scheduled = true;
    (this.options.schedule ?? queueMicrotask)(() => {
      this.#scheduled = false;
      if (this.#listeners.size === 0) return;
      const state = this.state;
      for (const listener of this.#listeners) listener(state);
    });
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  announces,
  focusFollows,
  keepsTheLastGoodTree,
  quietWhenHarmless,
  readonlyRefuses,
  resolveTwice,
  showsANumberConflict,
  actTogether,
  undoAfter,
  undoesEach,
  undoesOnlyItsOwn,
} from "./structured.harness";

declare namespace StructuredEditor {
  /** each action undoes as one step, and all of them restore the text byte for byte */
  export type Undo = Expect<Invoke<typeof undoesEach, []>, "=", { restored: true; eachStep: true; canUndo: true }>;

  /** undo takes back this editor's work and leaves somebody's typing alone */
  export type UndoIsOwn = Expect<
    Invoke<typeof undoesOnlyItsOwn, []>,
    "=",
    '{\n  "name": "demo!",\n  "count": 10,\n  "tags": ["a", "b"]\n}'
  >;

  /**
   * where somebody else has written since, an undo never leaves a value that
   * nobody wrote: two numbers in one, or a string's words without the string
   */
  export type UndoAfterSomebodyElse = Table<
    typeof undoAfter,
    [
      [args: ['{"ohms": 100}', ["ohms"], { op: "set"; value: 220 }, ["220", 3, "330"]], expected: { undone: "something was written in it since"; text: '{"ohms": 330}' }],
      [args: ['{"cards": []}', ["cards"], { op: "insert"; index: 0; value: "back" }, ["back", 4, "42"]], expected: { undone: "something was written in it since"; text: '{"cards": ["42"]}' }],
      [args: ['{"ohms": 100, "volts": 9}', ["ohms"], { op: "set"; value: 220 }, ["9", 1, "12"]], expected: { undone: true; text: '{"ohms": 100, "volts": 12}' }],
      [args: ['{"name": "lamp"}', ["name"], { op: "set"; value: "lamps" }, ["lamps", 0, "my "]], expected: { undone: "something was written in it since"; text: '{"name": "my lamps"}' }],
    ]
  >;

  /** a write and an undo are announced, so they get stored; a refusal and somebody else's edit are not */
  export type Announces = Expect<Invoke<typeof announces, []>, "=", 2>;

  export type Readonly = Expect<
    Invoke<typeof readonlyRefuses, []>,
    "=",
    { outcome: { ok: false; why: "this file is read-only" }; text: true }
  >;

  /** with no tree at all, the last clean one is there to show read-only */
  export type LastGood = Expect<
    Invoke<typeof keepsTheLastGoodTree, []>,
    "=",
    {
      afterEmptying: { root: false; lastGood: "object" };
      afterBreaking: { root: "object"; lastGoodIsNow: '{\n  "name": "demo",\n  "count": 10,\n  "tags": ["a", "b"]\n}' };
    }
  >;

  /** `2030`: on the node it happened to, offering both, the same on both sides, settled everywhere by one choice */
  export type NumberConflict = Expect<
    Invoke<typeof showsANumberConflict, []>,
    "=",
    { conflicts: [{ on: ["n"]; choices: ["20", "30"] }]; sameOnBoth: true; after: '{"n": 20, "m": 1}'; left: 0 }
  >;

  /** two different keys added at once: a structural conflict, and not worth anybody's attention */
  export type Harmless = Expect<Invoke<typeof quietWhenHarmless, []>, "=", { conflicts: 0; problems: 0 }>;

  /** settled by somebody else first: the second choice is refused, not applied on top */
  export type SingleSettlement = Expect<
    Invoke<typeof resolveTwice, []>,
    "=",
    { again: { ok: false; why: "that has already been settled" }; text: '{"n": 30}' }
  >;

  /** focus held by anchor survives keys added above it and its parent being renamed */
  export type Focus = Expect<Invoke<typeof focusFollows, []>, "=", ["renamed", "target"]>;

  /**
   * What a person is shown when two people act at once -- including the two
   * kinds no parser can see: values GLUED across a deletion (`[72, 3]`,
   * `"count": 17`) and entries ORPHANED by the removal of what held them.
   */
  export type ShownConflicts = Table<
    typeof actTogether,
    [
      [args: [initial: '{"n": 10}', a: [["n"], { op: "set"; value: 20 }], b: [["n"], { op: "set"; value: 30 }]], expected: { text: '{"n": 2030}'; conflicts: ["together: 20 | 30"] }],
      [args: [initial: '{"items": [1, 2, 3]}', a: [["items", 0], { op: "remove" }], b: [["items", 0], { op: "set"; value: 7 }]], expected: { text: '{"items": [72, 3]}'; conflicts: ["glued: 7 | 2"] }],
      [args: [initial: '{"count": 1, "items": [1, 2]}', a: [["items"], { op: "remove" }], b: [["items", 0], { op: "set"; value: 7 }]], expected: { text: '{"count": 17}'; conflicts: ["glued: 1 | 7"] }],
      [args: [initial: '{"items": [1, 2]}', a: [["items"], { op: "set"; value: 7 }], b: [["items", 0], { op: "set"; value: 7 }]], expected: { text: '{"items": 77}'; conflicts: ["glued: 7 | 7"] }],
      [args: [initial: '{"a": 1, "f": {"on": true}}', a: [["f"], { op: "remove" }], b: [["f"], { op: "add"; key: "new"; value: 1 }]], expected: { text: '{"a": 1, "new": 1}'; conflicts: ['orphaned: , "new": 1'] }],
      [args: [initial: '{"s": "foo"}', a: [["s"], { op: "set"; value: "bar" }], b: [["s"], { op: "set"; value: "baz" }]], expected: { text: '{"s": "bar""baz"}'; conflicts: ['together: "bar" | "baz"'] }],
      [args: [initial: '{"a": 1, "b": 2}', a: [["a"], { op: "set"; value: 5 }], b: [["b"], { op: "set"; value: 6 }]], expected: { text: '{"a": 5, "b": 6}'; conflicts: [] }],
    ]
  >;
}
