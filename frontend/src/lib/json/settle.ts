/**
 * Settling a shared JSON text after people changed it at once -- the same
 * way on every client, so that nobody has to be asked.
 *
 * THE RULE: merge as deep as both sides agree on what kind of value they
 * were changing, and below that, one side wins.
 *
 *   object    key by key: different keys both stay, the same key goes one
 *             level down, removing beats changing
 *   array     element by element: insertions both stay, the same element
 *             goes one level down, removing beats changing
 *   text      character by character, as a plain `Y.Text` merges -- when
 *             BOTH sides typed inside it, and it is still text afterwards
 *   anything  one side wins: the higher client id
 *   else
 *
 * "Both sides typed inside it" is not a schema's say-so. It is how each side
 * wrote: typing in Monaco always lands between a string's quotes, and so
 * does a structured editor that edits text a character at a time (a
 * notebook cell, a board's label). A structured editor that replaces a whole
 * token -- tldraw changing `"red"` to `"blue"`, the JSON tree setting a value
 * -- is saying the value is atomic, and its edit never shares a gap with
 * somebody's typing inside the old one: what was typed there is left with
 * nothing on either side (`straysIn`) and goes, as an edit of a value that
 * was removed. So the merge needs no schema; a format only says, with a
 * `Policy`, which values may be typed into at all.
 *
 * How the CRDT already does most of this: two people inserting at DIFFERENT
 * places never collide, so different keys, different elements and typing in
 * different parts of one string all merge by themselves. What is left is
 * insertions into the SAME gap (`conflictsIn`, `forksIn`), numbers glued
 * across a deletion (`seamsIn`), and edits stranded inside something
 * somebody removed (`straysIn`). Each is settled here by DELETING -- the
 * losing side's characters, and whatever was typed into them (`deleteBuiltOn`) --
 * and every client chooses the same characters, so clients settling one
 * conflict at once make one deletion between them, which Yjs merges.
 *
 * ONLY WHERE PEOPLE CHANGED IT AT ONCE. What one person writes and deletes
 * leaves the same traces, so a client settles only after something crossed
 * (`crossings.ts`). Not every client sees it cross. One that did is enough.
 */
import type * as Y from "yjs";

import type { Edit } from "./compile";
import { Crossings } from "./crossings";
import {
  walk,
  type Node,
  type Projection,
  type Segment,
  type Span,
} from "./parse";
import {
  deleteBuiltOn,
  conflictsIn,
  edgeSeparatorsIn,
  forksIn,
  keepRun,
  looksLikeEntry,
  seamsIn,
  straysIn,
  write,
  type Conflict,
  type Run,
} from "./shared";

// ── what may be typed into ─────────────────────────────────────────────────

/**
 * Which values people type into, so that two of them typing into one at
 * once is a merge rather than a collision.
 *
 * `string`: the value is text. `array`: the value is a list of strings that
 * together are one text -- a notebook cell's `source`, kept as lines, where
 * pressing Enter splits one string into two.
 */
export type Policy = {
  text?: (path: Segment[], kind: "string" | "array") => boolean;
};

/** Plain JSON: every string is text, and nothing else is. */
export const PLAIN: Policy = { text: (_path, kind) => kind === "string" };

const end = (span: Span) => span.offset + span.length;
/** Whether `inner` lies wholly inside `outer`, ends included. */
export const within = (inner: Span, outer: Span) =>
  inner.offset >= outer.offset && end(inner) <= end(outer);
/** Whether two spans overlap. Spans that only meet, one ending where the other starts, do not. */
export const overlaps = (a: Span, b: Span) =>
  a.offset < end(b) && b.offset < end(a);

/**
 * Whether a conflict is two people typing into one text, which is a merge.
 *
 * The conflict must lie strictly INSIDE a value the policy calls text --
 * between a string's quotes, or a list of lines' brackets -- and that value
 * must still be what it was: a string, or a list of nothing but strings,
 * with no problem anywhere in it. Somebody typing a quote, or a number into
 * a list of lines, has stopped typing text, and that collision is settled
 * like any other.
 */
export const isTyping = (
  projection: Projection,
  conflict: Span,
  policy: Policy,
): boolean => {
  const text = policy.text ?? PLAIN.text!;
  const strictlyIn = (node: Node) =>
    node.offset < conflict.offset && end(conflict) < end(node);
  for (let node = projection.root; node !== undefined && strictlyIn(node);) {
    if (node.intact) {
      if (node.kind === "string" && text(node.path, "string")) return true;
      if (
        node.kind === "array" &&
        node.children.every((child) => child.kind === "string") &&
        text(node.path, "array")
      )
        return true;
    }
    node = node.children.find(strictlyIn);
  }
  return false;
};

/**
 * Whether a span of text that doesn't read lies strictly inside a string,
 * going by its own line. No string in JSON holds a line end, so this is still
 * certain when somebody has left a quote or a bracket open further up, and the
 * parse takes the strings after it for something else. What people typed in one
 * is no reason why the text doesn't read, so it waits until the text does.
 */
export const isInLinesString = ({ text, problems }: Projection, span: Span): boolean => {
  if (problems.length === 0) return false;
  const from = text.lastIndexOf("\n", span.offset - 1) + 1;
  const stop = text.indexOf("\n", from);
  const line = text.slice(from, stop < 0 ? undefined : stop);
  for (const { index, 0: string } of line.matchAll(/(?<=^|[\s,:[{])"(?:[^"\\]|\\.)*"(?=\s*(?:[,:\]}]|$))/g))
    if (from + index < span.offset && end(span) < from + index + string.length) return true;
  return false;
};

/**
 * Whether a concurrent insertion made something nobody wrote: it left a
 * parse problem inside itself, or one token -- a value or a key -- is made
 * of more than one person's characters, which is how `10 -> 20` and `10 ->
 * 30` at once become `2030` and why nothing but the structure could see it.
 *
 * Every concurrent insertion is a conflict structurally, and most are
 * harmless: two people adding different keys at the end of an object leave
 * two whole properties side by side.
 */
export const worthShowing = (
  projection: Projection,
  conflict: Conflict,
): (Conflict & { node?: Node }) | undefined => {
  const last = end(conflict);
  const problem = projection.problems.some(
    (one) => conflict.offset <= one.offset && one.offset <= last,
  );
  const owners = (span: Span) => {
    const clients = new Set<Run>();
    for (const run of conflict.runs)
      for (const piece of run.pieces)
        if (overlaps(piece, span)) clients.add(run);
    return clients.size;
  };
  /**
   * Only the nodes the conflict reaches into. Every answer below is about a
   * node overlapping it, and a document gathers harmless conflicts as people
   * work -- walking all of it once for each would cost the size of the file
   * times their number, on every refresh.
   */
  const reachedNodes: Node[] = [];
  const reach = (node: Node | undefined) => {
    if (node === undefined) return;
    const span = node.property ?? node;
    if (span.offset > last || conflict.offset > end(span)) return;
    reachedNodes.push(node);
    for (const child of node.children) reach(child);
  };
  reach(projection.root);
  let landedNode: Node | undefined;
  for (const node of reachedNodes) {
    const scalar = node.kind !== "object" && node.kind !== "array";
    if (scalar && owners(node) > 1) landedNode = node;
    if (node.key && owners(node.key) > 1) landedNode = node;
  }
  if (landedNode === undefined && problem) {
    for (const node of reachedNodes) {
      const span = node.property ?? node;
      if (within(conflict, span)) landedNode = node;
    }
  }
  if (landedNode === undefined && !problem) return undefined;
  return { ...conflict, node: landedNode };
};

// ── settling ─────────────────────────────────────────────────────────────────

/** What a format knows about its own text, asked by `settlement`. */
export type Judge = {
  /** Settle this concurrent insertion by keeping one side? */
  matters: (conflict: Conflict) => boolean;
  /** Where the numbers are, to look for two glued across a deletion. */
  numbers: () => Span[];
  /**
   * Drop this insertion, stranded inside something that was removed? With
   * every stranded insertion there is, since what one of them is depends on
   * what is left when the others go.
   */
  shouldDrop: (stray: Conflict, all: Conflict[]) => boolean;
  /**
   * Of what is about to be cleared up -- strays, and what was typed into a
   * side that lost -- the parts to leave: things that stand on their own,
   * whatever they were typed against.
   */
  spared?: (clearing: Span[]) => Span[];
  /**
   * What two people who each removed or moved an item leave between whole items:
   * a comma too many, or one item twice. Nothing they did crossed
   * (`Crossings.areSeveral`).
   */
  betweenItems?: () => Edit[];
  /** Any other deletions the format knows to make: the same on every client. */
  extra?: () => Edit[];
};

/**
 * Deletions merged where they overlap or touch. A settlement collects them
 * from several rules that can name the same characters, and two deletions of
 * one range, applied one after the other, would take the second from what
 * the first left -- somebody else's text.
 */
export const disjoint = (deletions: Edit[]): Edit[] => {
  const sortedDeletions = [...deletions].sort((a, b) => a.offset - b.offset);
  const mergedDeletions: Edit[] = [];
  for (const one of sortedDeletions) {
    const last = mergedDeletions.at(-1);
    if (last !== undefined && one.offset <= last.offset + last.length)
      last.length = Math.max(
        last.length,
        one.offset + one.length - last.offset,
      );
    else mergedDeletions.push({ offset: one.offset, length: one.length, content: "" });
  }
  return mergedDeletions;
};

/** `edits`, deletions all, without the parts that fall in `spans`. */
const sparing = (edits: Edit[], spans: Span[]): Edit[] =>
  spans.reduce(
    (left, span) =>
      left.flatMap((one) => {
        if (!overlaps(one, span)) return [one];
        const before = { offset: one.offset, length: span.offset - one.offset, content: "" };
        const after = { offset: end(span), length: end(one) - end(span), content: "" };
        return [before, after].filter((part) => part.length > 0);
      }),
    edits,
  );

/**
 * A number and every number character running straight on from it. The
 * parse reads `-2-1` as the number `-2` and some junk; it is two values set
 * at once and glued, and `seamsIn` can only split what it is shown whole.
 */
export const numberRun = (text: string, number: Span): Span => {
  let stop = number.offset + number.length;
  while (stop < text.length && /[0-9eE+\-.]/.test(text[stop])) stop++;
  return { offset: number.offset, length: stop - number.offset };
};

/** The higher client's run: the one every client keeps. */
export const winner = (runs: Run[]) =>
  runs.reduce((best, run) => (run.client > best.client ? run : best));

/**
 * The deletions that settle everything `judge` says needs settling, or none.
 * Deletions only, and the same on every client holding the same text.
 */
export const settlement = (text: Y.Text, judge: Judge, crossings?: Crossings): Edit[] => {
  /** Whether what is left of something gone may be cleared up; if not, it may be somebody's who isn't done. */
  const mayClear = crossings === undefined || crossings.any;
  const between = () => judge.betweenItems?.() ?? [];
  if (!mayClear && !crossings.isAsFound) return disjoint(between());
  const edits: Edit[] = [];
  const takenSpans: Span[] = [];
  const free = (span: Span) => !takenSpans.some((one) => overlaps(one, span));
  /** Every run dropped: what was typed into them goes as well (`deleteBuiltOn`). */
  const losers: Run[] = [];
  /** Deletions that clear up what is left of something gone: never what is whole. */
  const clearing = (deletions: Edit[]) =>
    deletions.length === 0 ? [] : sparing(deletions, judge.spared?.(deletions) ?? []);

  for (const conflict of [...conflictsIn(text), ...forksIn(text)]) {
    if (!free(conflict) || !judge.matters(conflict)) continue;
    const winningRun = winner(conflict.runs);
    edits.push(...keepRun(conflict, winningRun));
    losers.push(...conflict.runs.filter((run) => run !== winningRun));
    takenSpans.push(conflict);
  }

  const numbers = mayClear ? judge.numbers() : [];
  if (numbers.length > 0)
    for (const seam of seamsIn(text, numbers, crossings)) {
      if (!free(seam)) continue;
      /**
       * Removing beats changing: the half typed against text that is now
       * gone is an edit of what was removed, and goes. Only when that does
       * not tell them apart does the higher client win.
       */
      const fresh = seam.runs.filter((run) => !run.stale);
      edits.push(
        ...keepRun(seam, fresh.length === 1 ? fresh[0] : winner(seam.runs)),
      );
      takenSpans.push(seam);
    }

  /**
   * COLLISIONS FIRST, debris after. What is stranded is judged by what the
   * file is like around it, and a collision being settled this round is
   * still in the text: judged now, a piece of a perfectly good value can
   * look like the remains of a removed one. So when anything collided,
   * that is all this round settles; what is left is judged on the next.
   */
  if (edits.length > 0) {
    if (losers.length > 0) edits.push(...clearing(deleteBuiltOn(text, losers)));
    return disjoint(edits);
  }

  if (!mayClear) return disjoint(between());

  const strays = straysIn(text, crossings);
  const leftovers: Edit[] = [];
  for (const stray of strays) {
    if (!free(stray) || !judge.shouldDrop(stray, strays)) continue;
    leftovers.push(
      ...stray.runs[0].pieces.map(({ offset, length }) => ({
        offset,
        length,
        content: "",
      })),
    );
    takenSpans.push(stray);
  }

  edits.push(...clearing(leftovers));
  for (const comma of edgeSeparatorsIn(text))
    if (free(comma)) edits.push(comma);
  for (const more of [...between(), ...(judge.extra?.() ?? [])]) if (free(more)) edits.push(more);
  return disjoint(edits);
};

/**
 * The judge for a document read as one parse -- a plain JSON file, a
 * notebook: the rule at the top of this file, with `policy` saying what is
 * text.
 */
export const documentJudge = (
  projection: Projection,
  policy: Policy = PLAIN,
): Judge => {
  const decide = decider(projection);
  return {
    matters: (conflict) => {
      if (isTyping(projection, conflict, policy) || isInLinesString(projection, conflict)) return false;
      if (worthShowing(projection, conflict) !== undefined) return true;
      /**
       * The same key added twice at once is valid, and one of them must go:
       * keys are never merged -- two renames merged make a third key nobody
       * wrote.
       */
      for (const node of walk(projection.root))
        if (
          node.duplicate !== undefined &&
          overlaps(node.property ?? node, conflict)
        )
          return true;
      return false;
    },
    numbers: () => {
      const spans: Span[] = [];
      for (const node of walk(projection.root))
        if (node.kind === "number" && !isInLinesString(projection, node)) spans.push(numberRun(projection.text, node));
      return spans;
    },
    /**
     * An insertion with both of its neighbors removed is an edit of
     * something that is gone -- removing a thing beats changing it. Dropped
     * when it is a whole property (it would otherwise land one level up,
     * valid and in the wrong place) or when it does not parse where it
     * landed. One person typing, then deleting on both sides of what they
     * typed, leaves the same trace: a whole property goes only if it crossed.
     */
    shouldDrop: (stray, all) => decide(all).has(stray),
  };
};

/**
 * Which stranded insertions go, decided together, left to right.
 *
 * Several can sit side by side -- a value typed over the old one, and an
 * edit of the property that was removed after it -- and what each is
 * depends on the others: a whole value is in its place only if what is
 * glued after it goes. So each is judged with the ones before it as they
 * were decided and the ones after it gone.
 */
const decisions = new WeakMap<Conflict[], Set<Conflict>>();
const decider = (projection: Projection) => (all: Conflict[]) => {
  const decision = decisions.get(all);
  if (decision) return decision;
  const droppedStrays = new Set<Conflict>();
  const orderedStrays = [...all].sort((a, b) => a.offset - b.offset);
  orderedStrays.forEach((stray, n) => {
    const blankedStrays = [...droppedStrays, ...orderedStrays.slice(n + 1)];
    if (shouldDropOne(projection, stray, blankedStrays)) droppedStrays.add(stray);
  });
  decisions.set(all, droppedStrays);
  return droppedStrays;
};

const shouldDropOne = (
  projection: Projection,
  stray: Conflict,
  blankedStrays: Conflict[],
): boolean => {
  /**
   * Never part of a token: dropping half a string or a number makes a
   * worse mess than either half. And typing inside text is a merge.
   */
  if (isInLinesString(projection, stray)) return false;
  for (const node of walk(projection.root)) {
    if (node.kind !== "string" && node.kind !== "number") continue;
    if (!overlaps(node, stray)) continue;
    if (!within(node, stray)) return false;
  }
  if (stray.isCrossed !== false && looksLikeEntry(stray.runs[0].text)) return true;
  /**
   * A whole value where a value goes is somebody's new value -- typed
   * over the old one, whose own characters are its left neighbor and
   * deleted, beside a neighbor on the right that somebody else removed.
   * It looks stranded, and it is the one thing there that is current.
   */
  if (inPlace(blank(projection.text, blankedStrays), stray)) return false;
  return projection.problems.some(
    (one) => stray.offset <= one.offset && one.offset <= end(stray),
  );
};

/** `text` with `strays` blanked out: offsets stay true. */
export const blank = (text: string, strays: readonly Conflict[]) => {
  let out = text;
  for (const other of strays) {
    for (const piece of other.runs[0].pieces)
      out =
        out.slice(0, piece.offset) +
        " ".repeat(piece.length) +
        out.slice(end(piece));
  }
  return out;
};

const isValue = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** Whether `span` of `text` is one whole JSON value between a value's delimiters. */
const inPlace = (text: string, span: Span) => {
  if (!isValue(text.slice(span.offset, end(span)))) return false;
  let before = span.offset - 1;
  while (before >= 0 && /\s/.test(text[before])) before--;
  let after = end(span);
  while (after < text.length && /\s/.test(text[after])) after++;
  return (
    (before < 0 || ":[,".includes(text[before])) &&
    (after >= text.length || ",]}".includes(text[after]))
  );
};

/** How a {@link Settler} reads the text, whom it tells, and when it settles. */
export type Options = {
  /** How to read the text, each time it is settled; undefined to leave it be. */
  judge: (text: string) => Judge | undefined;
  /** Called after every settlement, so the file gets stored. */
  onWrite?: () => void;
  /** Default: a microtask. A view passes an animation frame. */
  schedule?: (callback: () => void) => void;
  /** The origins of whatever else mends this text for its document. */
  repairs?: readonly unknown[];
};

/**
 * Settles one shared text whenever it changes: what every client holding a
 * JSON document does, whether or not it is showing its structure.
 */
export class Settler {
  readonly text: Y.Text;
  readonly options: Options;
  /** Its own writes: read back like anybody else's, since settling can take more than one round. */
  readonly origin = { settler: Math.random().toString(36).slice(2) };
  #scheduled = false;
  #destroyed = false;
  readonly crossings: Crossings;
  #observe = () => this.#schedule();

  constructor(text: Y.Text, options: Options) {
    this.text = text;
    this.options = options;
    this.crossings = new Crossings(text, [this.origin, ...(options.repairs ?? [])]);
    text.observe(this.#observe);
    this.#schedule();
  }

  /** Settle now. True if anything was written. */
  flush(): boolean {
    this.#scheduled = false;
    if (this.#destroyed || this.text.doc === null || !this.crossings.isOpen) return false;
    const judge = this.options.judge(this.text.toString());
    if (judge === undefined) return false;
    const edits = settlement(this.text, judge, this.crossings);
    if (edits.length === 0) return false;
    write(this.text, edits, this.origin);
    this.options.onWrite?.();
    return true;
  }

  destroy() {
    this.#destroyed = true;
    this.text.unobserve(this.#observe);
    this.crossings.destroy();
  }

  #schedule() {
    if (this.#scheduled || this.#destroyed) return;
    this.#scheduled = true;
    (this.options.schedule ?? queueMicrotask)(() => this.flush());
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Configure,
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { everyPair, holdsUp, inTurn, leftBroken, leftHalfWritten, leftOpenAbove, replaceLine, retypeUnseen, setInAnyOrder, together, soakWithoutSettling } from "./settle.harness";

declare namespace settlement {
  /**
   * THE RULE, case by case: two people at once, every client settling. Text
   * both typed into merges; anything else, one side wins -- the higher
   * client (here, the second) -- and removing beats changing.
   */
  export type Rule = Table<
    typeof together,
    [
      /** typing at the same place in one string: both kept */
      [
        args: [
          initial: '{"s": "hello"}',
          ops: [
            { path: ["s"]; typedText: "x"; at: 5 },
            { path: ["s"]; typedText: "y"; at: 5 },
          ],
        ],
        expected: { text: '{"s": "helloxy"}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"s": "hello"}',
          ops: [
            { path: ["s"]; typedText: "abc"; at: 2 },
            { path: ["s"]; typedText: "XYZ"; at: 2 },
          ],
        ],
        expected: { text: '{"s": "heabcXYZllo"}'; agree: true; clean: true },
      ],
      /** a number set twice: one wins, not `2030` */
      [
        args: [
          initial: '{"n": 10}',
          ops: [
            { path: ["n"]; op: "set"; value: 20 },
            { path: ["n"]; op: "set"; value: 30 },
          ],
        ],
        expected: { text: '{"n": 30}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"n": 5, "s": "t"}',
          ops: [{ path: ["n"]; over: "77" }, { path: ["n"]; over: "88" }],
        ],
        expected: { text: '{"n": 88, "s": "t"}'; agree: true; clean: true },
      ],
      /** a string REPLACED twice is atomic: one wins, not `"bar""baz"` */
      [
        args: [
          initial: '{"s": "foo"}',
          ops: [
            { path: ["s"]; op: "set"; value: "bar" },
            { path: ["s"]; op: "set"; value: "baz" },
          ],
        ],
        expected: { text: '{"s": "baz"}'; agree: true; clean: true },
      ],
      /** replaced while somebody typed inside it: the replacement, whichever side */
      [
        args: [
          initial: '{"s": "red"}',
          ops: [
            { path: ["s"]; op: "set"; value: "blue" },
            { path: ["s"]; typedText: "x"; at: 1 },
          ],
        ],
        expected: { text: '{"s": "blue"}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"s": "red"}',
          ops: [
            { path: ["s"]; typedText: "x"; at: 1 },
            { path: ["s"]; op: "set"; value: "blue" },
          ],
        ],
        expected: { text: '{"s": "blue"}'; agree: true; clean: true },
      ],
      /** keys are never merged */
      [
        args: [
          initial: '{"x": 0}',
          ops: [
            { path: []; op: "add"; key: "a"; value: 1 },
            { path: []; op: "add"; key: "a"; value: 2 },
          ],
        ],
        expected: { text: '{"x": 0, "a": 2}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"k": 0, "z": 1}',
          ops: [
            { path: ["k"]; op: "rename"; name: "p" },
            { path: ["k"]; op: "rename"; name: "q" },
          ],
        ],
        expected: { text: '{"q": 0, "z": 1}'; agree: true; clean: true },
      ],
      /** different keys, different elements: both stay */
      [
        args: [
          initial: '{"a": 1, "b": 2}',
          ops: [
            { path: ["a"]; op: "set"; value: 5 },
            { path: ["b"]; op: "set"; value: 6 },
          ],
        ],
        expected: { text: '{"a": 5, "b": 6}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"a": [1]}',
          ops: [
            { path: ["a"]; op: "insert"; index: 1; value: 2 },
            { path: ["a"]; op: "insert"; index: 1; value: 3 },
          ],
        ],
        expected: { text: '{"a": [1, 2, 3]}'; agree: true; clean: true },
      ],
      /** removing beats changing: an edit of a removed thing goes with it */
      [
        args: [
          initial: '{"a": 1, "f": {"on": true}}',
          ops: [
            { path: ["f"]; op: "remove" },
            { path: ["f"]; op: "add"; key: "new"; value: 1 },
          ],
        ],
        expected: { text: '{"a": 1}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"items": [1, 2, 3]}',
          ops: [
            { path: ["items", 0]; op: "remove" },
            { path: ["items", 0]; op: "set"; value: 7 },
          ],
        ],
        expected: { text: '{"items": [2, 3]}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"count": 1, "items": [1, 2]}',
          ops: [
            { path: ["items"]; op: "remove" },
            { path: ["items", 0]; op: "set"; value: 7 },
          ],
        ],
        expected: { text: '{"count": 1}'; agree: true; clean: true },
      ],
      [
        args: [
          initial: '{"items": [1, 2]}',
          ops: [
            { path: ["items"]; op: "set"; value: 7 },
            { path: ["items", 0]; op: "set"; value: 7 },
          ],
        ],
        expected: { text: '{"items": 7}'; agree: true; clean: true },
      ],
      /** a list of lines is one text: Enter in one place and typing in the same place both stay */
      [
        args: [
          initial: '{"src": ["ab\\n", "cd"]}',
          ops: [
            { path: ["src", 0]; typedText: '\\n", "'; at: 1 },
            { path: ["src", 0]; typedText: "Q"; at: 1 },
          ],
          lines: "src",
        ],
        expected: {
          text: '{"src": ["a\\n", "Qb\\n", "cd"]}';
          agree: true;
          clean: true;
        },
      ],
    ]
  >;

  /**
   * What one person types stays, however it looks to a rule for two: a line
   * typed above an old one that is then deleted has nothing left beside it, as
   * an edit of something that somebody else removed has.
   */
  export type OnePersonsLine = Table<
    typeof replaceLine,
    [
      [args: [open: 1, others: 0], expected: { line: '"born": 1815,'; agree: true }],
      /** somebody looking on */
      [args: [open: 2, others: 0], expected: { line: '"born": 1815,'; agree: true }],
      /** and others who typed elsewhere in the file */
      [args: [open: 2, others: 1], expected: { line: '"born": 1815,'; agree: true }],
      [args: [open: 4, others: 3], expected: { line: '"born": 1815,'; agree: true }],
    ]
  >;

  /** One person editing by the line, with undo, while somebody looks on: nothing they wrote is ever taken out, not even a comma. */
  export type OnePersonsEdits = Configure<{ timeout: 60_000 }, Expect<
    Invoke<typeof inTurn, [people: 1, sessions: 150]>,
    "=",
    { letters: 0; commas: 0; first: "" }
  >>;

  /** And two who take turns, each hearing the other before every key. */
  export type InTurn = Configure<{ timeout: 60_000 }, Expect<
    Invoke<typeof inTurn, [people: 2, sessions: 100]>,
    "=",
    { letters: 0; commas: 0; first: "" }
  >>;

  /**
   * Copies that heard things in different orders know of different crossings
   * and settle different things, and all end with one text. What is left wrong
   * in a few is a value set again and again by people who had not heard of
   * each other's, as before settling asked what crossed: the bounds are those.
   */
  export type InAnyOrder = Table<
    typeof setInAnyOrder,
    [
      [args: [people: 2, sessions: 400, most: 3], expected: { diverged: 0; fewWrong: true }],
      [args: [people: 3, sessions: 400, most: 40], expected: { diverged: 0; fewWrong: true }],
    ]
  >;

  /** Two values that people left in one gap with nobody there to settle it are settled for whoever opens the file, until they change it. */
  export type LeftBroken = Table<
    typeof leftBroken,
    [
      [args: [types: false], expected: '{"n": 30, "s": "t!"}'],
      [args: [types: true], expected: '{"n": 2030, "s": "t!"}'],
    ]
  >;

  /** A line that one person left half-written, where an old one was, is still there when they come back. */
  export type LeftHalfWritten = Expect<Invoke<typeof leftHalfWritten, []>, "=", '"born": 18'>;

  /** What two people typed in one string is still there while somebody writes above it and the text doesn't read. */
  export type LeftOpenAbove = Table<
    typeof leftOpenAbove,
    [
      [args: ["in one place"], expected: '"s": "one Ada Ben two three"'],
      [args: ["in a removed word"], expected: '"s": "one Ben three"'],
    ]
  >;

  /**
   * Every pair of 27 things two people can do to one file at once. Four end
   * with a problem a person must fix, all one case: the last two entries of
   * a list removed at once leave a comma. JSON has one comma fewer than
   * entries, so whichever comma a removal takes, one end of a list has this
   * case; and taking the comma away in settling would take it from somebody
   * who has just backspaced the last entry in the text, mid-edit.
   */
  export type EveryPair = Expect<
    Invoke<typeof everyPair, []>,
    "=",
    { tried: 729; bad: 4; onlyCommas: true }
  >;

  /**
   * People doing anything to one small file for 30 rounds, hearing each
   * other at once or only now and then. Nobody ever ends up with a
   * different text. Without settling, almost every session ends broken;
   * with it, few -- and what is left is a problem shown in the tree.
   */
  /** Heavy on purpose: many sessions, many rounds. */
  export type Soak = Configure<{ timeout: 30_000 }, Table<
    typeof holdsUp,
    [
      [
        args: [people: 2, seeds: 40, rounds: 30, hear: 0.95, most: 4],
        expected: { diverged: 0; fewBroken: true },
      ],
      [
        args: [people: 3, seeds: 30, rounds: 30, hear: 0.95, most: 9],
        expected: { diverged: 0; fewBroken: true },
      ],
    ]
  >>;
  /**
   * Two values typed side by side by people who never saw each other's --
   * one replaced a value the other never heard of -- settle to one, negative
   * ones too: `-2-1` is read as `-2` and junk, and was left glued for good.
   */
  export type UnseenReplacements = Table<
    typeof retypeUnseen,
    [
      [args: [values: ["4", "3", "2", "1"]], expected: { text: '{"x": 1, "y": 1}'; agree: true }],
      [args: [values: ["-4", "-3", "-2", "-1"]], expected: { text: '{"x": -1, "y": 1}'; agree: true }],
      [args: [values: ["-4", "3", "-2.5", "-1e3"]], expected: { text: '{"x": -1e3, "y": 1}'; agree: true }],
    ]
  >;

  export type SoakWithoutSettling = Expect<
    Invoke<typeof soakWithoutSettling, [people: 2, seeds: 40, rounds: 30, hear: 0.95]>,
    ">",
    20
  >;
}
