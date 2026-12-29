/**
 * The structured editor's hands on the shared `Y.Text`: writing, anchoring --
 * and noticing when two people changed the same thing at once.
 */
import * as Y from "yjs";

import type { Edit } from "./compile";
import type { Crossings } from "./crossings";
import type { Span } from "./parse";

/** See {@link write}. */
export type WriteOptions = { newFirst?: boolean };

/**
 * Apply `edits` as ONE transaction, back to front so earlier offsets stay
 * true. One transaction is what makes a structured action reach everybody as
 * one change and undo as one step.
 *
 * Synchronous with the read it was compiled from: nothing can land between
 * computing offsets from `text.toString()` and using them.
 *
 * `newFirst`: a value replaced has the new one typed BEFORE the old is
 * deleted, so against what stands before it, which stays. Two people replacing
 * one value then typed in the same gap, whoever had already seen a third
 * person's value there, and settling finds the two (`conflictsIn`). Typed after
 * the deletion, the second is typed against the value it deletes, and the two
 * end up side by side, `[[1,0],[0,1]][[2,0],[0,2]]`, in a file that no longer
 * reads. Every format's document writes so. The plain JSON tree does not: its
 * values are typed into by hand as well, against the same characters, and more
 * of those pairs then glue (`settle.harness.ts`'s `everyPair`).
 */
export const write = (text: Y.Text, edits: Edit[], origin: unknown, { newFirst = false }: WriteOptions = {}) => {
  const doc = text.doc;
  if (doc === null) throw new Error("this text is not in a document");
  doc.transact(() => {
    for (const edit of [...edits].sort((a, b) => b.offset - a.offset)) {
      if (newFirst && edit.content) text.insert(edit.offset, edit.content);
      if (edit.length > 0) text.delete(edit.offset + (newFirst ? edit.content.length : 0), edit.length);
      if (!newFirst && edit.content) text.insert(edit.offset, edit.content);
    }
  }, origin);
};

/**
 * A place in the text that moves with it.
 *
 * What the structured editor holds its focus by: an offset goes stale the
 * moment somebody types above it, and a path the moment somebody renames a
 * parent. A relative position stays on the same character, wherever that ends up.
 */
export const anchor = (text: Y.Text, offset: number) =>
  Y.createRelativePositionFromTypeIndex(text, offset);

/** Where an anchor is now, or undefined if its document has gone. */
export const resolve = (
  text: Y.Text,
  position: Y.RelativePosition,
): number | undefined => {
  if (text.doc === null) return undefined;
  return Y.createAbsolutePositionFromRelativePosition(position, text.doc)
    ?.index;
};

// -- conflicts ---------------------------------------------------------------------

/** One person's characters, as they now sit in the merged text. */
export type Run = {
  client: number;
  /** The visible pieces, in order -- usually one. */
  pieces: { offset: number; length: number }[];
  text: string;
  /**
   * Every character of the run by id, deleted ones included: what somebody
   * else may have typed against, after seeing it (`deleteBuiltOn`).
   */
  clocks?: { clock: number; length: number }[];
  /**
   * Typed against text that has since been removed -- an edit of something
   * that is gone. Only `seamsIn` says so.
   */
  stale?: boolean;
};

/**
 * Text that two or more people inserted at the SAME place without either
 * having seen the other's.
 *
 * How it is told apart from ordinary sequential typing: every Yjs insertion
 * records the character it went after (`origin`) and the one it went before
 * (`rightOrigin`), as they stood when it was typed. Two insertions with the
 * same pair, from different clients, went into the same gap -- and if either
 * had seen the other, it would name the other's characters as a neighbor
 * instead. So the pair is a precise test for "concurrent, same place", and
 * every client holding the merged document computes the same answer, which
 * means nothing has to be sent to anybody to agree on it.
 *
 * This is what the design's open question on numbers needed: `10 -> 20` and
 * `10 -> 30` at once merge to `2030`, which is valid JSON and wrong, and no
 * parser can see it. The structure can.
 */
export type Conflict = {
  offset: number;
  length: number;
  runs: Run[];
  /** Of an insertion whose neighbors are gone (`straysIn`): it was typed by somebody who had not heard that they were (`Crossings`). */
  isCrossed?: boolean;
};

export type ID = { client: number; clock: number };

/** The parts of a Yjs `Item` this reads. Internal to Yjs, stable across 13.x. */
export type Item = {
  id: ID;
  length: number;
  origin: ID | null;
  rightOrigin: ID | null;
  deleted: boolean;
  countable: boolean;
  right: Item | null;
  content: { str?: string };
};

/** The first item of a text, the others at its `right`. */
export const firstItem = (text: Y.Text) => (text as unknown as { _start: Item | null })._start;

/** Characters typed in a row, by their identity, `at` so far from where they were looked for. */
export type Characters = { client: number; clock: number; length: number; at: number };

/** The characters in each of `spans`, which are in order and apart. */
export const charactersAt = (text: Y.Text, spans: Span[]): Characters[][] => {
  const found: Characters[][] = spans.map(() => []);
  let [offset, n] = [0, 0];
  for (let item = firstItem(text); item !== null && n < spans.length; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const end = offset + item.length;
    // One item can reach into several spans.
    for (let m = n; m < spans.length && spans[m].offset < end; m++) {
      const from = Math.max(offset, spans[m].offset);
      const length = Math.min(end, spans[m].offset + spans[m].length) - from;
      if (length > 0) found[m].push({ client: item.id.client, clock: item.id.clock + from - offset, length, at: from - spans[m].offset });
    }
    offset = end;
    while (n < spans.length && spans[n].offset + spans[n].length <= offset) n++;
  }
  return found;
};

/**
 * Whether an item is text, live or deleted. A deleted item whose content has
 * been collected is `ContentDeleted`, which calls itself uncountable -- but
 * it is exactly the deleted text the detectors below need to see, so it is
 * kept, and only live text is counted towards offsets.
 */
const counts = (item: Item) => item.deleted || item.countable;

/**
 * The struct holding character `id`, by binary search over that client's
 * structs -- which Yjs keeps in clock order. Every lookup below goes through
 * here, so detecting conflicts is linear in the document rather than
 * quadratic: a document gains an item for most keystrokes, deleted ones
 * included, and is reparsed on every one.
 */
export const structAt = (
  text: Y.Text,
  id: ID,
): (Item & { deleted: boolean }) | undefined => {
  const store = (
    text.doc as unknown as { store: { clients: Map<number, Item[]> } } | null
  )?.store;
  const structs = store?.clients.get(id.client);
  if (structs === undefined) return undefined;
  let low = 0;
  let high = structs.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const struct = structs[middle];
    if (id.clock < struct.id.clock) high = middle - 1;
    else if (id.clock >= struct.id.clock + struct.length) low = middle + 1;
    else return struct;
  }
  return undefined;
};

/** Whether the character `id` names has been deleted. Collected structs count as deleted. */
export const isDeletedAt = (text: Y.Text, id: ID | null) =>
  id !== null && structAt(text, id)?.deleted === true;

const key = (id: ID | null, otherwise: string) =>
  id === null ? otherwise : `${id.client}:${id.clock}`;
const lastOf = (item: Item) =>
  `${item.id.client}:${item.id.clock + item.length - 1}`;

/**
 * What an insertion was typed after: the origin of its FIRST character.
 *
 * Not simply `origin`. When later edits split one insertion into pieces,
 * Yjs gives every piece after the first the character before it as its
 * origin -- a character of the same insertion, and often one somebody has
 * since replaced -- and the original's right neighbor as its own. Read
 * naively, a piece of a record typed in one go looks stranded the moment
 * the token before it is changed and the text after it is removed: it is
 * neither. Walking back through the same client's consecutive characters
 * finds where the typing began, and what it began against.
 */
export const findBurstOrigin = (text: Y.Text, item: Item): ID | null => {
  let at = item;
  let origin = item.origin;
  while (
    origin !== null &&
    origin.client === at.id.client &&
    origin.clock === at.id.clock - 1
  ) {
    const struct = structAt(text, origin);
    if (struct === undefined || struct.origin === undefined) break;
    at = struct;
    origin = struct.origin;
  }
  return origin;
};

/**
 * What the start of an insertion was typed BEFORE: the right neighbor of
 * the first character of the burst `item` belongs to -- the same person's
 * characters, each typed straight after the last (`findBurstOrigin`).
 */
const burstRight = (text: Y.Text, item: Item): ID | null => {
  let at = item;
  let origin = item.origin;
  while (
    origin !== null &&
    origin.client === at.id.client &&
    origin.clock === at.id.clock - 1
  ) {
    const struct = structAt(text, origin);
    if (struct === undefined || struct.origin === undefined) break;
    at = struct;
    origin = struct.origin;
  }
  if (at.id.client === item.id.client && origin !== null && at !== item) {
    // `at` is the struct holding the burst's first character; a struct's right origin is its own first character's.
    return at.rightOrigin;
  }
  return item.rightOrigin;
};

/**
 * Everything typed INTO `runs` after somebody saw them -- an edit of a value
 * that is being dropped -- as deletions of what is visible of it, and of
 * what was typed into that in turn.
 *
 * Dropping a run alone would leave those edits behind with nothing around
 * them: one person sets a key, a second sets the same key at the same moment,
 * a third changes the first one's value -- and keeping the second leaves the
 * third's value standing on its own, `{"n3""note":"n4"}`. The rule is the
 * one for a removed record: changing a thing does not survive its removal.
 */
export const deleteBuiltOn = (text: Y.Text, runs: Run[]): Edit[] => {
  const ranges = new Map<number, { clock: number; length: number }[]>();
  const add = (client: number, clock: number, length: number) => {
    const list = ranges.get(client) ?? [];
    list.push({ clock, length });
    ranges.set(client, list);
  };
  for (const run of runs)
    for (const one of run.clocks ?? []) add(run.client, one.clock, one.length);
  const inside = (id: ID | null) =>
    id !== null &&
    (ranges.get(id.client) ?? []).some(
      (one) => id.clock >= one.clock && id.clock < one.clock + one.length,
    );

  /**
   * Deleted characters as well as visible ones: an edit typed against
   * somebody's edit of a dropped run, which has since been deleted itself,
   * is still built on the dropped run -- only the visible ones are deleted.
   */
  const all: { item: Item; offset: number }[] = [];
  let offset = 0;
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  ) {
    if (!counts(item)) continue;
    all.push({ item, offset });
    if (!item.deleted) offset += item.length;
  }
  const takenItems = new Set<{ item: Item; offset: number }>();
  for (let hasGrown = true; hasGrown;) {
    hasGrown = false;
    for (const one of all) {
      if (takenItems.has(one) || !inside(findBurstOrigin(text, one.item))) continue;
      takenItems.add(one);
      add(one.item.id.client, one.item.id.clock, one.item.length);
      hasGrown = true;
    }
  }
  return [...takenItems]
    .filter(({ item }) => !item.deleted)
    .map(({ item, offset }) => ({ offset, length: item.length, content: "" }));
};

/**
 * Every place in `text` where people inserted concurrently.
 *
 * Each character is grouped by the gap it went into -- its `origin` and
 * `rightOrigin`. Typing straight on gives every character a gap of its own
 * (each goes after the one before), so a gap shared by characters from two
 * clients is a real collision and nothing else.
 *
 * What each side contributed is then the colliding character and the
 * characters its author typed straight on after it: same client, each going
 * after the last, with the same neighbor on the right. That is the RUN a
 * resolution keeps or drops -- starting at the collision, so that keeping one
 * side can never take the text that was there before either of them.
 */
export const conflictsIn = (text: Y.Text): Conflict[] => {
  type Placement = { item: Item; offset: number; right: string };
  /** A character that starts somebody's insertion: an item, from character `from` on. */
  type Member = { placement: Placement; from: number };
  const placements: Placement[] = [];
  const after = new Map<string, Placement[]>();
  const placementOf = new Map<Item, Placement>();

  let offset = 0;
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  ) {
    if (!counts(item)) continue;
    const one = { item, offset, right: key(item.rightOrigin, "end") };
    placements.push(one);
    if (item.origin !== null) {
      const followers = after.get(key(item.origin, "")) ?? [];
      followers.push(one);
      after.set(key(item.origin, ""), followers);
    }
    placementOf.set(item, one);
    if (!item.deleted) offset += item.length;
  }

  /**
   * Members grouped by gap. An item's first character is in the gap it
   * records; every later character of an item is in the gap after its
   * predecessor, with the item's right neighbor -- which is how a person
   * typing on from their own last character is stored, since Yjs merges
   * that into the same item and keeps no origin for it.
   */
  const byGap = new Map<string, Member[]>();
  const join = (gap: string, member: Member) => {
    const group = byGap.get(gap) ?? [];
    group.push(member);
    byGap.set(gap, group);
  };
  for (const one of placements) {
    const { origin } = one.item;
    const gap = `${key(origin, "start")}|${one.right}`;
    join(gap, { placement: one, from: 0 });
    if (origin === null) continue;
    /** The character after this one's origin, if it sits inside the same item as the origin. */
    const struct = structAt(text, origin);
    const holder =
      struct !== undefined && origin.clock + 1 < struct.id.clock + struct.length
        ? placementOf.get(struct)
        : undefined;
    if (
      holder !== undefined &&
      holder.right === one.right &&
      byGap.get(gap)!.length === 1
    )
      join(gap, {
        placement: holder,
        from: origin.clock + 1 - holder.item.id.clock,
      });
  }

  const runFrom = ({ placement: start, from }: Member): Run => {
    const pieces: Run["pieces"] = [];
    const clocks: NonNullable<Run["clocks"]> = [];
    let text = "";
    const client = start.item.id.client;
    for (
      let at: Placement | undefined = start, skip = from;
      at !== undefined;
      skip = 0
    ) {
      clocks.push({
        clock: at.item.id.clock + skip,
        length: at.item.length - skip,
      });
      if (!at.item.deleted) {
        const piece = {
          offset: at.offset + skip,
          length: at.item.length - skip,
        };
        const last = pieces.at(-1);
        if (last !== undefined && last.offset + last.length === piece.offset)
          last.length += piece.length;
        else pieces.push(piece);
        text += (at.item.content.str ?? "").slice(skip);
      }
      const current: Placement = at;
      at = after
        .get(lastOf(current.item))
        ?.find(
          (next) =>
            next.item.id.client === client && next.right === start.right,
        );
    }
    return { client, pieces, text, clocks };
  };

  const conflicts: Conflict[] = [];
  for (const group of byGap.values()) {
    if (new Set(group.map((member) => member.placement.item.id.client)).size < 2)
      continue;
    const runs = group.map(runFrom).filter((run) => run.pieces.length > 0);
    if (new Set(runs.map((run) => run.client)).size < 2) continue;
    const starts = runs.flatMap((run) =>
      run.pieces.map((piece) => piece.offset),
    );
    const ends = runs.flatMap((run) =>
      run.pieces.map((piece) => piece.offset + piece.length),
    );
    const start = Math.min(...starts);
    conflicts.push({ offset: start, length: Math.max(...ends) - start, runs });
  }
  return conflicts.sort((a, b) => a.offset - b.offset);
};

/**
 * Insertions typed after the SAME character by different people, neither
 * having seen the other -- the concurrency `conflictsIn` cannot see.
 *
 * `conflictsIn` asks for the same neighbor on both sides, and that is exact
 * for one edit against one edit. It misses a person who had already put
 * something of their own to the right of that character: their next edit
 * there names it as its right neighbor, somebody else's names whatever
 * they saw, and the two land side by side as `"b""a"` or `28441` with no
 * gap in common. Same character on the left is the test here, and "saw the
 * other" is answered by the right neighbors: an insertion made after seeing
 * another one at that place has it -- or something typed at the same place
 * since, which has it in turn -- on its right.
 *
 * Not used by the JSON editor, which shows conflicts to a person and has
 * its false-alarm rate measured against `conflictsIn`; a whiteboard settles
 * them itself (`whiteboard/settling.ts`).
 */
export const forksIn = (text: Y.Text): Conflict[] => {
  type Placement = { item: Item; offset: number };
  const placements: Placement[] = [];
  const placementOf = new Map<Item, Placement>();
  const after = new Map<string, Placement[]>();
  let offset = 0;
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  ) {
    if (!counts(item)) continue;
    const one = { item, offset };
    placements.push(one);
    placementOf.set(item, one);
    if (item.origin !== null) {
      const list = after.get(key(item.origin, "")) ?? [];
      list.push(one);
      after.set(key(item.origin, ""), list);
    }
    if (!item.deleted) offset += item.length;
  }

  /** An insertion from its first character: what of it is visible, and every clock it holds. */
  const runOf = (start: Placement): Run => {
    const pieces: Run["pieces"] = [];
    const clocks: NonNullable<Run["clocks"]> = [];
    let content = "";
    const client = start.item.id.client;
    for (let at: Placement | undefined = start; at !== undefined;) {
      clocks.push({ clock: at.item.id.clock, length: at.item.length });
      if (!at.item.deleted) {
        const last = pieces.at(-1);
        if (last !== undefined && last.offset + last.length === at.offset)
          last.length += at.item.length;
        else pieces.push({ offset: at.offset, length: at.item.length });
        content += at.item.content.str ?? "";
      }
      const lastClock: number = at.item.id.clock + at.item.length - 1;
      at = after
        .get(`${client}:${lastClock}`)
        ?.find(
          (next) =>
            next.item.id.client === client &&
            next.item.id.clock === lastClock + 1,
        );
    }
    return { client, pieces, text: content, clocks };
  };

  const holds = (run: Run, id: ID | null) =>
    id !== null &&
    id.client === run.client &&
    (run.clocks ?? []).some(
      (one) => id.clock >= one.clock && id.clock < one.clock + one.length,
    );

  const conflicts: Conflict[] = [];
  for (const [origin, group] of after) {
    // First characters of insertions only: a continuation is part of the run before it.
    const starts = group.filter(
      ({ item }) =>
        !(
          item.origin!.client === item.id.client &&
          item.origin!.clock === item.id.clock - 1
        ),
    );
    if (new Set(starts.map(({ item }) => item.id.client)).size < 2) continue;
    const runs = starts.map(runOf);
    /** Whether `seer` was typed with `seenRun` already there, to its right. */
    const hasSeen = (seer: Placement, seenRun: Run) => {
      let right = seer.item.rightOrigin;
      for (let steps = 0; right !== null && steps < 10_000; steps++) {
        if (holds(seenRun, right)) return true;
        const struct = structAt(text, right);
        if (
          struct === undefined ||
          struct.id.clock !== right.clock ||
          key(struct.origin, "") !== origin
        )
          return false;
        right = struct.rightOrigin;
      }
      return false;
    };
    /** Clusters of runs where every link is two people who did not see each other. */
    const cluster = runs.map((_, n) => n);
    const root = (n: number): number =>
      cluster[n] === n ? n : (cluster[n] = root(cluster[n]));
    for (let a = 0; a < runs.length; a++)
      for (let b = a + 1; b < runs.length; b++) {
        if (runs[a].client === runs[b].client) continue;
        if (hasSeen(starts[a], runs[b]) || hasSeen(starts[b], runs[a])) continue;
        cluster[root(a)] = root(b);
      }
    const groups = new Map<number, Run[]>();
    runs.forEach((run, n) => {
      if (run.pieces.length === 0) return;
      const list = groups.get(root(n)) ?? [];
      list.push(run);
      groups.set(root(n), list);
    });
    for (const together of groups.values()) {
      if (new Set(together.map((run) => run.client)).size < 2) continue;
      const starts = together.flatMap((run) =>
        run.pieces.map((piece) => piece.offset),
      );
      const ends = together.flatMap((run) =>
        run.pieces.map((piece) => piece.offset + piece.length),
      );
      const start = Math.min(...starts);
      conflicts.push({
        offset: start,
        length: Math.max(...ends) - start,
        runs: together,
      });
    }
  }
  return conflicts.sort((a, b) => a.offset - b.offset);
};

/** The edits that settle `conflict` by keeping one person's run and dropping the others'. */
export const keepRun = (conflict: Conflict, keptRun: Run): Edit[] =>
  conflict.runs
    .filter((run) => run !== keptRun)
    .flatMap((run) =>
      run.pieces.map(({ offset, length }) => ({ offset, length, content: "" })),
    );

const NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/**
 * Numbers glued together across a deletion.
 *
 * The other way a merge makes a value nobody wrote. One person removes
 * `"items": [1, 2]` while another changes its `1` to `7`; the `7` survives
 * the removal and lands against whatever came before -- `"count": 1` becomes
 * `"count": 17`, valid and wrong, with no two insertions in the same gap for
 * `conflictsIn` to find.
 *
 * What it looks like in the structure: inside one token, two neighboring
 * characters from different clients, deleted text between them, and one of
 * them typed against text that is now gone -- its origin, or the other's
 * right neighbor, is deleted. The deleted text itself is not kept (Yjs
 * collects it), but its ids and the fact of its deletion are, and that is
 * enough.
 *
 * ONLY NUMBERS, split where both halves are numbers. Glued strings, keys or
 * booleans do not parse (`"a""b"`, `truefalse`), so the problem view shows
 * them already; a number is the one value that glues into another valid
 * one. And the narrower the test, the fewer false alarms: deletions next to
 * old typing, done one after another, can look like this too, and Yjs keeps
 * no record of who deleted what or when that would tell them apart. With
 * `crossings`, only where one of the halves crossed.
 */
export const seamsIn = (
  text: Y.Text,
  numbers: { offset: number; length: number }[],
  crossings?: Crossings,
): Conflict[] => {
  const tokens = numbers;
  type Visible = { item: Item; offset: number; between: Item[] };
  const visible: Visible[] = [];
  let offset = 0;
  let between: Item[] = [];
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  ) {
    if (!counts(item)) continue;
    if (item.deleted) {
      between.push(item);
      continue;
    }
    visible.push({ item, offset, between });
    between = [];
    offset += item.length;
  }
  const isDeleted = (id: ID | null) => isDeletedAt(text, id);
  /**
   * One person typing one stretch of text, some of it since deleted: the
   * same client, clocks running on without a gap. That is what deleting a
   * digit from the middle of a number looks like, and it is not a conflict.
   */
  const oneStretch = (items: Item[]) =>
    items.every(
      (item, n) =>
        n === 0 ||
        (item.id.client === items[n - 1].id.client &&
          item.id.clock === items[n - 1].id.clock + items[n - 1].length),
    );

  const conflicts: Conflict[] = [];
  const whole = text.toString();
  for (const token of tokens) {
    const end = token.offset + token.length;
    /** Visible items are in offset order: find the first one reaching into the token, then walk. */
    let low = 0;
    let high = visible.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (visible[middle].offset + visible[middle].item.length <= token.offset)
        low = middle + 1;
      else high = middle;
    }
    const inside: Visible[] = [];
    for (let n = low; n < visible.length && visible[n].offset < end; n++)
      inside.push(visible[n]);
    for (let n = 1; n < inside.length; n++) {
      const [left, right] = [inside[n - 1], inside[n]];
      /** Whether an id is one of these visible items' characters. */
      const among = (id: ID | null, items: Visible[]) =>
        id !== null &&
        items.some(
          ({ item }) =>
            item.id.client === id.client &&
            id.clock >= item.id.clock &&
            id.clock < item.id.clock + item.length,
        );
      /**
       * SIDE BY SIDE, nothing deleted between. Two people each replaced the
       * value -- one of them replacing a version the other never saw -- and
       * neither typed knowing the other's: `173` changed to `137` by somebody
       * who had not seen `86` typed over it, and `13786` is the merge.
       * Typing INTO a number knows its neighbor: it begins after a
       * character of it, or with one of them as the next character. These
       * know neither.
       */
      let blind = false;
      if (right.between.length === 0) {
        if (left.item.id.client === right.item.id.client) continue;
        if (among(findBurstOrigin(text, right.item), inside.slice(0, n))) continue;
        if (among(left.item.rightOrigin, inside.slice(n))) continue;
        blind = true;
      } else if (oneStretch([left.item, ...right.between, right.item])) continue;
      /**
       * The RIGHT neighbor, not the left. Yjs puts every insertion after any
       * deleted text before it, so a deleted origin is ordinary; a deleted
       * right neighbor means something was live after the cursor when it
       * was typed and has been removed since -- underneath the typist.
       */
      const leftStale = isDeleted(left.item.rightOrigin);
      const rightStale = isDeleted(right.item.rightOrigin);
      if (!blind && !leftStale && !rightStale) continue;
      if (crossings && !crossings.has(left.item) && !crossings.has(right.item)) continue;
      const seam = right.offset;
      /** Both halves must be numbers on their own: what two glued values look like. */
      if (
        !NUMBER.test(whole.slice(token.offset, seam)) ||
        !NUMBER.test(whole.slice(seam, end))
      )
        continue;
      conflicts.push({
        offset: token.offset,
        length: token.length,
        runs: [
          {
            client: left.item.id.client,
            pieces: [{ offset: token.offset, length: seam - token.offset }],
            text: whole.slice(token.offset, seam),
            stale: leftStale,
          },
          {
            client: right.item.id.client,
            pieces: [{ offset: seam, length: end - seam }],
            text: whole.slice(seam, end),
            stale: rightStale,
          },
        ],
      });
      break;
    }
  }
  return conflicts;
};

/**
 * Text added inside something that was removed at the same time.
 *
 * Somebody adds a key to an object while somebody else removes the object:
 * the new key survives the removal and lands one level up, valid and in the
 * wrong place. In the structure, it is an insertion whose neighbors on BOTH
 * sides, as they stood when it was typed, are now deleted -- whoever typed
 * it was typing into a place that no longer exists. Offered as one run, to
 * be dropped or kept.
 *
 * ONLY WHOLE PROPERTIES (`ENTRY`). That is the one orphan that parses -- a
 * key landing in the object one level up -- and so the one nothing else
 * would show.
 */
export const orphansIn = (text: Y.Text): Conflict[] =>
  straysIn(text).filter((orphan) => looksLikeEntry(orphan.runs[0].text));

/**
 * Every insertion whose neighbors on both sides are now deleted, whatever it
 * looks like -- `orphansIn` before it narrows to whole properties.
 *
 * For a reader that can say more than the text can about what belongs where:
 * a whiteboard, whose every record is written by code, knows that a stray
 * value sitting where a record was removed is the remains of an edit to that
 * record, and drops it (`whiteboard/settling.ts`). With `crossings`, each also
 * says whether it crossed: if not, it may be one person's own.
 */
export const straysIn = (text: Y.Text, crossings?: Crossings): Conflict[] => {
  const items: Item[] = [];
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  )
    if (counts(item)) items.push(item);
  const isDeleted = (id: ID | null) => isDeletedAt(text, id);
  const conflicts: Conflict[] = [];
  let offset = 0;
  let current: Conflict | undefined;
  let lastId: string | undefined;
  for (const item of items) {
    if (item.deleted) continue;
    /**
     * Its neighbors on both sides, as they stood when typed, are gone --
     * or it goes on a burst of typing that began between two that are: a
     * person still typing into a value somebody replaced, their caret now
     * against the new value, is still changing the old one.
     */
    const orphan =
      isDeleted(findBurstOrigin(text, item)) &&
      (isDeleted(item.rightOrigin) || isDeleted(burstRight(text, item)));
    const continues =
      current !== undefined &&
      item.origin !== null &&
      key(item.origin, "") === lastId;
    if (orphan || continues) {
      if (current === undefined || !continues) {
        current = {
          offset,
          length: 0,
          runs: [
            {
              client: item.id.client,
              pieces: [{ offset, length: 0 }],
              text: "",
            },
          ],
        };
        conflicts.push(current);
      }
      current.length += item.length;
      current.runs[0].pieces[0].length += item.length;
      current.runs[0].text += item.content.str ?? "";
      if (crossings) current.isCrossed = current.isCrossed || crossings.has(item);
      lastId = lastOf(item);
    } else {
      current = undefined;
    }
    offset += item.length;
  }
  return conflicts;
};

/**
 * Separators left at the edge of a list by an insertion whose neighbor was
 * removed at the same time: `{, "b": 2}` when one person added `"b"` after
 * the only entry and another removed that entry, or `[0, ]` when one added
 * an item before the first and another removed it. Deletions of that one
 * comma.
 *
 * Only an insertion's OWN first or last comma, and only when what it was
 * typed against is gone: a person who typed a comma at the edge of a list
 * has a neighbor there that is not deleted, so this never takes theirs.
 */
export const edgeSeparatorsIn = (text: Y.Text): Edit[] => {
  const items: { item: Item; offset: number }[] = [];
  let offset = 0;
  for (
    let item = firstItem(text);
    item !== null;
    item = item.right
  ) {
    if (!counts(item)) continue;
    if (!item.deleted) {
      items.push({ item, offset });
      offset += item.length;
    }
  }
  const whole = text.toString();
  const edits: Edit[] = [];
  for (let n = 0; n < items.length; n++) {
    const { item, offset } = items[n];
    const str = item.content.str ?? "";
    /**
     * The character it was typed after is gone. Not only an insertion's
     * first character: Yjs splits an insertion where part of it is deleted,
     * and the piece after names the deleted part as its left neighbor.
     */
    const lead = str.search(/\S/);
    if (
      lead >= 0 &&
      str[lead] === "," &&
      (isDeletedAt(text, item.origin) || isDeletedAt(text, findBurstOrigin(text, item)))
    ) {
      let before = offset - 1;
      while (before >= 0 && /\s/.test(whole[before])) before--;
      if (before >= 0 && (whole[before] === "{" || whole[before] === "["))
        edits.push({ offset: offset + lead, length: 1, content: "" });
    }
    // Its last character, a comma, before a closing bracket, with what it was typed against gone.
    const next = items[n + 1];
    /**
     * Nothing typed straight after its last character follows it. Not "the
     * next character is somebody else's": the same person can have typed
     * the text after it separately -- a moved item's copy, followed by what
     * the mover wrote next -- and then the copy's own trailing comma is still
     * the end of an insertion.
     */
    const endsInsertion =
      next === undefined ||
      !(
        next.item.origin !== null &&
        next.item.origin.client === item.id.client &&
        next.item.origin.clock === item.id.clock + item.length - 1
      );
    // Its last character that is not a space (`str.length` if none).
    let trail = str.length - 1;
    while (trail >= 0 && /\s/.test(str[trail])) trail--;
    if (trail < 0) trail = str.length;
    if (
      endsInsertion &&
      trail < str.length &&
      str[trail] === "," &&
      isDeletedAt(text, item.rightOrigin)
    ) {
      let after = offset + item.length;
      while (after < whole.length && /\s/.test(whole[after])) after++;
      if (
        after < whole.length &&
        (whole[after] === "}" || whole[after] === "]")
      )
        edits.push({ offset: offset + trail, length: 1, content: "" });
    }
  }
  return edits;
};

/** Whether `text` is what a structured editor writes when it adds a property. */
export const looksLikeEntry = (text: string) => ENTRY.test(text);

/**
 * What a property the structured editor added looks like: a separator and a
 * key, or a key and a separator. Only these are worth calling orphans: an
 * array item stranded in an object does not parse, so the problem view
 * already shows it, and anything smaller is somebody's typing that was
 * deleted around in two separate edits -- which looks exactly the same.
 */
const ENTRY =
  /^\s*,\s*"(?:[^"\\]|\\.)*"\s*:|^\s*"(?:[^"\\]|\\.)*"\s*:[\s\S]*,\s*$/;

// ── tests ────────────────────────────────────────────────────────────────────
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type {
  concurrently,
  converges,
  quietWhenTakingTurns,
  sequentially,
  settleByKeeping,
  typeTogether,
} from "./shared.harness";

declare namespace conflictsIn {
  /**
   * The design's conflict table, merged by real Yjs documents. Both copies
   * agree on the text, and both see the same conflict -- each side's
   * version, offered whole.
   */
  export type Numbers = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: '{"n": 10}',
        a: { path: ["n"]; op: "set"; value: 20 },
        b: { path: ["n"]; op: "set"; value: 30 },
      ]
    >,
    "=",
    { text: '{"n": 2030}'; agree: true; conflicts: [["20", "30"]] }
  >;
  export type Strings = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: '{"s": "foo"}',
        a: { path: ["s"]; op: "set"; value: "bar" },
        b: { path: ["s"]; op: "set"; value: "baz" },
      ]
    >,
    "=",
    { text: '{"s": "bar""baz"}'; agree: true; conflicts: [['"bar"', '"baz"']] }
  >;
  export type SameChange = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: '{"b": true}',
        a: { path: ["b"]; op: "set"; value: false },
        b: { path: ["b"]; op: "set"; value: false },
      ]
    >,
    "=",
    { text: '{"b": falsefalse}'; agree: true; conflicts: [["false", "false"]] }
  >;
  export type AddsToAnEmptyObject = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: "{}",
        a: { path: []; op: "add"; key: "a"; value: 1 },
        b: { path: []; op: "add"; key: "b"; value: 2 },
      ]
    >,
    "=",
    { text: '{"a": 1"b": 2}'; agree: true; conflicts: [['"a": 1', '"b": 2']] }
  >;
  export type SameKey = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: '{"x": 0}',
        a: { path: []; op: "add"; key: "a"; value: 1 },
        b: { path: []; op: "add"; key: "a"; value: 2 },
      ]
    >,
    "=",
    {
      text: '{"x": 0, "a": 1, "a": 2}';
      agree: true;
      conflicts: [[', "a": 1', ', "a": 2']];
    }
  >;
  /** different values touch different characters, and merge cleanly */
  export type DifferentValues = Expect<
    Invoke<
      typeof concurrently,
      [
        initial: '{"a": 1, "b": 2}',
        a: { path: ["a"]; op: "set"; value: 5 },
        b: { path: ["b"]; op: "set"; value: 6 },
      ]
    >,
    "=",
    { text: '{"a": 5, "b": 6}'; agree: true; conflicts: [] }
  >;

  /** one after the other is not a conflict, however the second person typed */
  export type Sequential = Expect<
    Invoke<
      typeof sequentially,
      [
        initial: '{"n": 10}',
        a: { path: ["n"]; op: "set"; value: 20 },
        b: { path: ["n"]; op: "set"; value: 30 },
      ]
    >,
    "=",
    { text: '{"n": 30}'; conflicts: 0 }
  >;

  /** two people typing at one spot in Monaco is the same thing, and found the same way */
  export type TypingAtOneSpot = Expect<
    Invoke<typeof typeTogether, [initial: '{"a": 1}', at: 7, a: "2", b: "3"]>,
    "=",
    [["2", "3"]]
  >;
}

declare namespace keepRun {
  /** keeping one version, on either side, settles it on both */
  export type Settles = Expect<
    Invoke<typeof settleByKeeping, [keptText: "30"]>,
    "=",
    {
      one: '{"n": 30, "after": true}';
      two: '{"n": 30, "after": true}';
      left: 0;
    }
  >;
}

declare namespace write {
  /**
   * THE PROPERTY: three replicas making random structured edits, hearing
   * each other in random order, always end on the same text. (Whether that
   * text parses is not promised -- concurrent edits to one value are meant
   * to break it visibly -- so it is not asserted here.)
   */
  export type Converges = Expect<
    Invoke<typeof converges, [trials: 150]>,
    "=",
    { diverged: 0; hasActed: true }
  >;
}

declare namespace seamsIn {
  /**
   * THE OTHER PROPERTY: two people taking turns -- structured edits, typing
   * inside values a keystroke at a time, deleting a character, typing over
   * a whole value, deleting lines, pasting -- almost never see a conflict:
   * at most one turn in two hundred. Not never; see the harness for why.
   */
  export type RareFalseAlarms = Table<
    typeof quietWhenTakingTurns,
    [
      [args: [turns: 800, seed: 5], expected: { rare: true; hasStructuredEdits: true }],
      [
        args: [turns: 800, seed: 23],
        expected: { rare: true; hasStructuredEdits: true },
      ],
    ]
  >;
}
