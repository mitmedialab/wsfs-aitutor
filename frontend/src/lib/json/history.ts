/**
 * What one writer did to a shared JSON text, to be taken back step by step: a
 * person in a structured editor, or the tutor.
 *
 * A STEP IS TAKEN BACK BY AN EDIT LIKE ANY OTHER, which says again what was
 * there before, and only where the text still says what the step left. Yjs's own
 * undo looks at characters: where the tutor made 220 of 100, and somebody 330 of
 * that, it brings the 100 back beside the 330. And what it puts back it can't be
 * asked to take away again without breaking up what is being typed there. Here
 * nothing is written unless all of it is right: the edit is tried on a copy of
 * the text first, as `compile.ts` tries every action.
 *
 * What others wrote anywhere else is no reason to refuse. Where the item beside
 * one is gone, or is new, the commas between them are other ones: the item is
 * then removed, or put in, as an action of its own.
 */
import * as Y from "yjs";

import { applyEdits, compile, targetOf, type Action, type Edit } from "./compile";
import { at, parentOf, project, valueOf, walk, type Json, type Node, type Projection, type Span } from "./parse";
import { charactersAt, write, type Characters, type WriteOptions } from "./shared";

/** Whether something was done, and if not, why, in words to show. */
export type Outcome = { ok: true } | { ok: false; why: string };

/** One stretch of a step: where what it wrote begins and ends, that, and what stood there before. */
type Stretch = {
  start: Y.RelativePosition;
  end: Y.RelativePosition;
  is: string;
  was: string;
  /** The characters that `was` was. Putting it back makes others, which take their place for the steps that are held by these. */
  replaced: Characters[];
};

/** A property or a list's item that a step took out, and what of. */
type Removed = { container: Y.RelativePosition; key?: string; value: Json };

type Step = {
  stretches: Stretch[];
  /** The step put one number, string or other value in another's place: there has to be nothing beside it that makes it a longer one. */
  isValue: boolean;
  removed?: Removed;
};

/** How many steps are kept. */
const MOST = 100;

const WRITTEN_SINCE: Outcome = { ok: false, why: "something was written in it since" };

const holds = (outer: Span, inner: Span) => outer.offset <= inner.offset && inner.offset + inner.length <= outer.offset + outer.length;

/** The property or list item that lies in `span` with all it has, if one does. */
const itemIn = (projection: Projection, span: Span): Node | undefined => {
  for (const node of walk(projection.root)) if (node.path.length > 0 && holds(span, node.property ?? node)) return node;
  return undefined;
};

/** What was put in, without the commas and spaces that came with it. */
const withoutCommas = (text: string) => text.replace(/^[\s,]+|[\s,]+$/g, "");

const countDuplicates = (projection: Projection) => [...walk(projection.root)].filter((node) => node.duplicate === "shadowed").length;

/** What one writer wrote in a text: `write` through it, and `undo` and `redo`. */
export class History {
  #done: Step[] = [];
  #undone: Step[] = [];
  /** The steps that are being made into one (`asOne`). */
  #joined: Step[] | undefined;

  constructor(
    readonly text: Y.Text,
    /** What its writes are made under. */
    readonly origin: unknown,
    /** The text as it is now, read. */
    readonly read: () => Projection,
    readonly options: WriteOptions = {},
  ) {}

  get canUndo() {
    return this.#done.length > 0;
  }

  get canRedo() {
    return this.#undone.length > 0;
  }

  /** Make `edits`, all placed in the text as it is now, as one step. */
  write(edits: Edit[], options = this.options): void {
    const step = this.#make(edits, options);
    if (this.#joined) this.#joined.push(step);
    else this.#keep(step);
    this.#undone = [];
  }

  /** What `work` writes is one step, in however many writes. */
  asOne<T>(work: () => T): T {
    const steps: Step[] = (this.#joined = []);
    try {
      return work();
    } finally {
      this.#joined = undefined;
      if (steps.length === 1) this.#keep(steps[0]);
      else if (steps.length > 1) this.#keep({ stretches: steps.flatMap((step) => step.stretches), isValue: false });
    }
  }

  #keep(step: Step) {
    this.#done.push(step);
    if (this.#done.length > MOST) this.#done.shift();
  }

  /** Take back the last step. One that can't be is forgotten, so that the next undo takes back the one before it. */
  undo(): Outcome {
    return this.#takeBack(this.#done, this.#undone, "nothing to undo");
  }

  /** Make again what was last taken back, on the same terms. */
  redo(): Outcome {
    return this.#takeBack(this.#undone, this.#done, "nothing to redo");
  }

  #takeBack(from: Step[], to: Step[], nothing: string): Outcome {
    const step = from.pop();
    if (step === undefined) return { ok: false, why: nothing };
    const found = this.#wordForWord(step);
    const edits = found?.map(({ offset, length, was }) => ({ offset, length, content: was })) ?? this.#asAnAction(step);
    if (edits === undefined) return WRITTEN_SINCE;
    const back = this.#make(edits, this.options);
    found?.forEach(({ replaced }, index) => this.#holdAgain(replaced, this.#placeOf(back.stretches[index].start)!));
    to.push(back);
    return { ok: true };
  }

  /** Write `edits`, and answer the step that they are. */
  #make(edits: Edit[], options: WriteOptions): Step {
    const before = this.read();
    const sorted = [...edits].sort((a, b) => a.offset - b.offset);
    const [only, ...others] = sorted;
    const isRemoval = only?.content === "";
    const removed = others.length === 0 && isRemoval ? this.#removedBy(only, before) : undefined;
    const isValue =
      others.length === 0 && !isRemoval && [...walk(before.root)].some(({ offset, length }) => offset === only?.offset && length === only.length);
    const replaced = charactersAt(this.text, sorted);
    write(this.text, edits, this.origin, options);
    let moved = 0;
    const stretches = sorted.map(({ offset, length, content }, index) => {
      const start = offset + moved;
      moved += content.length - length;
      return {
        start: this.#anchor(content, "start", start),
        end: this.#anchor(content, "end", start + content.length),
        is: content,
        was: before.text.slice(offset, offset + length),
        replaced: replaced[index],
      };
    });
    return { stretches, isValue, removed };
  }

  /**
   * What was written again from `start` on is there in the place of the
   * characters `replaced`: the steps held by those are held by these. One held by
   * a character that was gone before them waits for the step that took that.
   */
  #holdAgain(replaced: Characters[], start: number) {
    for (const { stretches } of [...this.#done, ...this.#undone])
      for (const stretch of stretches)
        for (const end of ["start", "end"] as const) {
          const { item: id, assoc } = stretch[end];
          const among = id && replaced.find(({ client, clock, length }) => client === id.client && clock <= id.clock && id.clock < clock + length);
          if (among) stretch[end] = this.#anchor(stretch.is, end, start + among.at + id.clock - among.clock + (assoc < 0 ? 1 : 0));
        }
  }

  /** A stretch is held by its own first and last character; with none, by those on either side. */
  #anchor(is: string, end: "start" | "end", index: number): Y.RelativePosition {
    return Y.createRelativePositionFromTypeIndex(this.text, index, (end === "start") === (is === "") ? -1 : 0);
  }

  #removedBy(span: Span, before: Projection): Removed | undefined {
    const item = itemIn(before, span);
    const container = item && parentOf(before, item);
    const value = item && valueOf(item);
    if (container === undefined || value === undefined) return undefined;
    return { container: Y.createRelativePositionFromTypeIndex(this.text, container.offset), key: item?.key?.name, value };
  }

  #placeOf(position: Y.RelativePosition): number | undefined {
    return Y.createAbsolutePositionFromRelativePosition(position, this.text.doc!)?.index;
  }

  /** The stretches as they are in the text now, in their order there, if each still says what the step left. */
  #find({ stretches }: Step, now: string): (Span & Stretch)[] | undefined {
    const found = stretches.map((stretch) => {
      const [start, end] = [this.#placeOf(stretch.start), this.#placeOf(stretch.end)];
      if (start === undefined || end === undefined || now.slice(start, end) !== stretch.is) return undefined;
      return { ...stretch, offset: start, length: stretch.is.length };
    });
    return found.every((one) => one !== undefined) ? found.sort((a, b) => a.offset - b.offset) : undefined;
  }

  /** Where what was there before can be put back, letter for letter: the comments in it too. */
  #wordForWord(step: Step): (Span & Stretch)[] | undefined {
    const now = this.read();
    const found = this.#find(step, now.text);
    if (found === undefined) return undefined;
    if (step.isValue && at(now, found[0].offset)?.length !== found[0].length) return undefined;
    const edits = found.map(({ offset, length, was }) => ({ offset, length, content: was }));
    const after = project(applyEdits(now.text, edits), now.dialect);
    const isWorse = after.problems.length > now.problems.length || countDuplicates(after) > countDuplicates(now);
    return isWorse ? undefined : found;
  }

  /** The item that the step put in taken out, or the one it took out put in, with the commas that takes now. */
  #asAnAction(step: Step): Edit[] | undefined {
    if (step.stretches.length !== 1) return undefined;
    const now = this.read();
    const action = step.removed ? this.#putIn(step, step.removed, now) : this.#takeOut(step, now);
    if (action === undefined) return undefined;
    const compilation = compile(now.text, action, now.dialect);
    return compilation.ok ? compilation.edits : undefined;
  }

  /** The comma that came with the item may have gone with the one beside it, so only the item itself is compared. */
  #takeOut({ stretches: [{ start, end, is, was }] }: Step, now: Projection): Action | undefined {
    const [offset, until] = [this.#placeOf(start), this.#placeOf(end)];
    if (offset === undefined || until === undefined || was.trim() !== "") return undefined;
    const item = itemIn(now, { offset, length: until - offset });
    const span = item && (item.property ?? item);
    const isAsLeft = span && now.text.slice(span.offset, span.offset + span.length) === withoutCommas(is);
    return isAsLeft ? { op: "remove", target: targetOf(item) } : undefined;
  }

  #putIn(step: Step, { container, key, value }: Removed, now: Projection): Action | undefined {
    const place = this.#placeOf(step.stretches[0].start);
    const into = at(now, this.#placeOf(container) ?? -1);
    if (place === undefined || into === undefined) return undefined;
    if (key !== undefined) return into.kind === "object" ? { op: "add", target: targetOf(into), key, value } : undefined;
    const index = into.children.filter((child) => child.offset + child.length <= place).length;
    return into.kind === "array" ? { op: "insert", target: targetOf(into), index, value } : undefined;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { backAndForward, takeBackAfter } from "./history.harness";

declare namespace History {
  type Written = "something was written in it since";

  /** what somebody else wrote where a step was is theirs: the step is not taken back, and nothing of it comes back beside their words */
  export type WhereSomebodyWrote = Table<
    typeof takeBackAfter,
    [
      [args: ['{"back": "Powerhouse"}', { op: "set"; path: "back"; value: "Mitochondria" }, [{ op: "set"; path: "back"; value: "ATP" }]], expected: { done: Written; text: '{"back": "ATP"}' }],
      [args: ['{"a": ["one", "two", "three"]}', { op: "move"; path: "a"; from: 0; to: 1 }, [{ op: "move"; path: "a"; from: 1; to: 2 }, { find: "one"; typed: "MINE "; isBefore: true }]], expected: { done: Written; text: '{"a": ["two", "three", "MINE one"]}' }],
      [args: ['{"a": 1, "b": 2}', { op: "remove"; path: "b" }, [{ op: "add"; path: ""; key: "b"; value: 3 }]], expected: { done: Written; text: '{"a": 1, "b": 3}' }],
    ]
  >;

  /** an item goes, or comes back, whatever became of the one beside it, with the commas that takes now */
  export type WhereANeighborChanged = Table<
    typeof takeBackAfter,
    [
      [args: ['{"a": []}', { op: "insert"; path: "a"; index: 0; value: 1 }, [{ op: "insert"; path: "a"; index: 1; value: 2 }]], expected: { done: true; text: '{"a": [2]}' }],
      [args: ['{"a": [1]}', { op: "remove"; path: "a[0]" }, [{ op: "insert"; path: "a"; index: 0; value: 2 }]], expected: { done: true; text: '{"a": [1, 2]}' }],
      [args: ['{"a": [1, 2, 3]}', { op: "remove"; path: "a[1]" }, [{ op: "remove"; path: "a[1]" }]], expected: { done: true; text: '{"a": [1, 2]}' }],
      [args: ['{"a": [1, 2]}', { op: "insert"; path: "a"; index: 2; value: 3 }, [{ op: "remove"; path: "a[1]" }]], expected: { done: true; text: '{"a": [1]}' }],
      [args: ['{}', { op: "add"; path: ""; key: "x"; value: 1 }, [{ op: "add"; path: ""; key: "y"; value: 2 }]], expected: { done: true; text: '{"y": 2}' }],
    ]
  >;

  /** a step is made again on the same terms */
  export type MadeAgain = Table<
    typeof takeBackAfter,
    [
      [args: ['{"ohms": 100}', { op: "set"; path: "ohms"; value: 220 }, [{ op: "set"; path: "ohms"; value: 330 }], { isRedone: true }], expected: { done: Written; text: '{"ohms": 330}' }],
      [args: ['{"a": ["one", "two"]}', { op: "remove"; path: "a[1]" }, [{ find: "two"; typed: "MINE "; isBefore: true }], { isRedone: true }], expected: { done: Written; text: '{"a": ["one", "MINE two"]}' }],
      [args: ['{"ohms": 100, "volts": 9}', { op: "set"; path: "ohms"; value: 220 }, [{ op: "set"; path: "volts"; value: 12 }], { isRedone: true }], expected: { done: true; text: '{"ohms": 220, "volts": 12}' }],
    ]
  >;

  /** while somebody is half-way through a value elsewhere, a step can be taken back, and one that was written in still can't */
  export type WhileTheTextDoesNotRead = Table<
    typeof takeBackAfter,
    [
      [args: ['{"ohms": 100, "volts": 9}', { op: "set"; path: "ohms"; value: 220 }, [{ find: "9"; typed: "" }]], expected: { done: true; text: '{"ohms": 100, "volts": }' }],
      [args: ['{"a": ["one"], "volts": 9}', { op: "insert"; path: "a"; index: 1; value: "two" }, [{ find: "9"; typed: "" }, { find: "two"; typed: "MINE "; isBefore: true }]], expected: { done: Written; text: '{"a": ["one", "MINE two"], "volts": }' }],
    ]
  >;

  /** one person alone goes back and forward through what they did, however much of it was in one place, and the text is what it was every time */
  export type BackAndForward = Expect<Invoke<typeof backAndForward, [files: 300]>, "=", { hasTaken: true; wrong: 0 }>;
}
