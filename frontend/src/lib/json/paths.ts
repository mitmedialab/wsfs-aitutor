/**
 * Where a value is in a JSON document: a path, as a list of segments or
 * written out (`cards[2].back`), and the node at one in a projection.
 *
 * And a path PINNED to the items of a format's keyed lists by their ids
 * rather than their indexes, so that it can be found again however those
 * lists have changed: how `JsonDocument` (`document.ts`) follows an edit
 * worked out from an old read, and finds an item it moved.
 *
 * The keyed lists' repairs (`list-repairs.ts`) and a format's judge
 * (`format-judge.ts`) find their lists here too.
 */
import { walk, type Node, type Projection, type Segment } from "./parse";

/** A path as a list of segments, or written out: `cards[2].back`, `tracks.0.steps.4`. See {@link parsePath}. */
export type PathLike = Segment[] | string;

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

/** A path as a person reads it: `cards[2].back`, or `the document` for the root. */
export const pathText = (path: readonly Segment[]) =>
  path.length === 0 ? "the document" : path.map((one) => (typeof one === "number" ? `[${one}]` : `.${one}`)).join("").replace(/^\./, "");

const samePath = (a: readonly Segment[], b: readonly Segment[]) =>
  a.length === b.length && a.every((segment, index) => segment === b[index]);

/** The node at a path in a projection; for a duplicated key, the one `JSON.parse` keeps. */
export const nodeAt = (projection: Projection, path: readonly Segment[]): Node | undefined => {
  // A duplicated key: the one JSON.parse keeps.
  let match: Node | undefined;
  for (const node of walk(projection.root))
    if (samePath(node.path, path) && (match === undefined || node.duplicate !== "shadowed")) match = node;
  return match;
};

// ── by id ────────────────────────────────────────────────────────────────────

/** A path whose keyed lists' items are named by id rather than index. */
export type PinnedPath = (Segment | { id: string })[];

/** The node at a path in some document's text, as it is at the moment of asking. */
export type Lookup = (path: readonly Segment[]) => Node | undefined;

/** The id of a keyed list's item, at an index, in some document's text. */
export const idAt = (list: Node | undefined, index: number): string | undefined => {
  const item = list?.children[index];
  const id = item?.kind === "object" ? item.children.find((child) => child.key?.name === "id")?.value : undefined;
  return typeof id === "string" ? id : undefined;
};

/** Whether `path` is one of a format's keyed lists. */
export const isKeyed = (keyedLists: readonly Segment[][] | undefined, path: readonly Segment[]) =>
  (keyedLists ?? []).some((list) => samePath(list, path));

/**
 * A path as `then` reads it, in the text `now`: every keyed list's index
 * found again by its item's id. Nothing if one is gone.
 */
export const follow = (segments: readonly Segment[], keyedLists: readonly Segment[][] | undefined, then: Lookup, now: Lookup): Segment[] | undefined => {
  const out: Segment[] = [];
  for (let n = 0; n < segments.length; n++) {
    const segment = segments[n];
    if (typeof segment === "number" && isKeyed(keyedLists, segments.slice(0, n))) {
      const id = idAt(then(segments.slice(0, n)), segment);
      if (id !== undefined) {
        const list = now(out);
        const index = list?.children.findIndex((_, at) => idAt(list, at) === id) ?? -1;
        if (index < 0) return undefined;
        out.push(index);
        continue;
      }
    }
    out.push(segment);
  }
  return out;
};

/**
 * An index into a list as `then` reads it, in the list `now`: `at`, where
 * the item there now is; `after`, just after the item before it (an
 * insertion's place). Unchanged in a list that is not keyed; -1 if the item
 * meant is gone.
 */
export const followIndex = (
  segments: readonly Segment[],
  path: readonly Segment[],
  index: number,
  keyedLists: readonly Segment[][] | undefined,
  then: Lookup,
  now: Lookup,
  how: "at" | "after",
): number => {
  if (!isKeyed(keyedLists, segments)) return index;
  const seenList = then(segments);
  const list = now(path);
  const find = (id: string | undefined) => (id === undefined ? -1 : (list?.children.findIndex((_, at) => idAt(list, at) === id) ?? -1));
  if (how === "after") {
    if (index <= 0) return 0;
    const before = find(idAt(seenList, index - 1));
    return before < 0 ? Math.min(index, list?.children.length ?? 0) : before + 1;
  }
  return find(idAt(seenList, index));
};

/** A path with each keyed list's index as its item's id, to find again however the list changes. */
export const pin = (path: readonly Segment[], projection: Projection, keyedLists: readonly Segment[][] | undefined): PinnedPath | undefined => {
  const pinnedPath: PinnedPath = [];
  for (let n = 0; n < path.length; n++) {
    const segment = path[n];
    if (typeof segment === "number" && isKeyed(keyedLists, path.slice(0, n))) {
      const id = idAt(nodeAt(projection, path.slice(0, n)), segment);
      if (id === undefined) return undefined;
      pinnedPath.push({ id });
    } else pinnedPath.push(segment);
  }
  return pinnedPath;
};

/**
 * Where a pinned path is in `projection`, if its items are all still there.
 * `ambiguous` when an item is there twice -- two people moved it at once,
 * and settling has yet to take the later copy out.
 */
export const unpin = (pinnedPath: PinnedPath, projection: Projection): Segment[] | undefined | "ambiguous" => {
  const path: Segment[] = [];
  for (const segment of pinnedPath) {
    if (typeof segment === "object") {
      const list = nodeAt(projection, path);
      const matches = (list?.children ?? []).flatMap((_, n) => (idAt(list, n) === segment.id ? [n] : []));
      if (matches.length === 0) return undefined;
      if (matches.length > 1) return "ambiguous";
      const at = matches[0];
      path.push(at);
    } else path.push(segment);
  }
  return path;
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { paths } from "./paths.harness";

declare namespace parsePath {
  /** a path written out reads as the list it names */
  export type Paths = Expect<
    Invoke<typeof paths, []>,
    "=",
    [["cards", 2, "back"], ["tracks", 0, "steps", 4], ["meta", "a.b", "c"], ["cells", 1, "source"]]
  >;
}
