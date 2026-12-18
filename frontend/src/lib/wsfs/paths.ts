/**
 * Paths, over a tree that has none.
 *
 * The wire is entirely id-addressed: an entry knows its name and its parent's
 * id, and nothing anywhere is a path. Both things that consume this client --
 * the editor's file provider and the kernel's filesystem -- are entirely
 * path-addressed. This is the seam between them, and it is derived from the
 * effective view, so a queued rename moves a file's path before the server has
 * answered.
 */
import { isLive, type Id, type Metadata } from "./contract";
import type { View } from "./effective";

export type Path = string;

export const SEPARATOR = "/";

export const normalize = (path: Path) =>
  path.split(SEPARATOR).filter(Boolean).join(SEPARATOR);

export const parent = (path: Path) =>
  normalize(path).split(SEPARATOR).slice(0, -1).join(SEPARATOR);

export const base = (path: Path) =>
  normalize(path).split(SEPARATOR).pop() ?? "";

export const join = (...parts: Path[]) => normalize(parts.join(SEPARATOR));

/**
 * A reachable entry is one every step of whose ancestry is live. Deleting a
 * folder tombstones the folder alone, so its contents keep their rows and
 * lose their path -- which is what a user means by deleting a folder.
 */
const walkPath = (view: View, entry: Metadata): Path | undefined => {
  const names: string[] = [];
  const visitedIds = new Set<Id>();
  let at: Metadata | undefined = entry;
  while (at !== undefined && !visitedIds.has(at.id)) {
    if (!isLive(at)) return undefined;
    visitedIds.add(at.id);
    names.unshift(at.name);
    at = at.parent == null ? undefined : view.get(at.parent);
    if (at === undefined && names.length < visitedIds.size) return undefined;
  }
  return names.join(SEPARATOR);
};

export type Index = {
  of: (id: Id) => Path | undefined;
  at: (path: Path) => Metadata | undefined;
  under: (path: Path) => Metadata[];
  paths: () => Path[];
};

/**
 * Built in one pass over the view rather than walked per lookup, because both
 * consumers ask for every path at once and then ask for one at a time.
 */
export const index = (view: View): Index => {
  const byId = new Map<Id, Path>();
  const byPath = new Map<Path, Metadata>();

  for (const entry of view.values()) {
    const path = walkPath(view, entry);
    if (path === undefined) continue;
    byId.set(entry.id, path);
    byPath.set(path, entry);
  }

  const childrenOf = (path: Path) => {
    const holder = byPath.get(normalize(path));
    const parentId = path === "" ? null : (holder?.id ?? undefined);
    if (parentId === undefined) return [];
    return [...view.values()].filter(
      (entry) => isLive(entry) && (entry.parent ?? null) === parentId,
    );
  };

  return {
    of: (id) => byId.get(id),
    at: (path) => byPath.get(normalize(path)),
    under: childrenOf,
    paths: () => [...byPath.keys()],
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build and from a plain-Node import.
import type {
  Expect,
  Invoke,
  Table,
} from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { pathsOf, childrenOf, entryAt, idAt } from "./paths.harness";

declare namespace normalize {
  /** empty segments go, whichever end or middle they were at */
  export type Cases = Table<
    typeof normalize,
    [
      [args: [path: "/a//b/"], expected: "a/b"],
      [args: [path: "a/b"], expected: "a/b"],
      [args: [path: "/"], expected: ""],
      [args: [path: ""], expected: ""],
    ]
  >;
}

declare namespace parent {
  export type Cases = Table<
    typeof parent,
    [
      [args: [path: "lib/util.py"], expected: "lib"],
      [args: [path: "/lib/sub/x.py/"], expected: "lib/sub"],
      /** a root-level entry's parent is the root, spelled "" */
      [args: [path: "main.py"], expected: ""],
    ]
  >;
}

declare namespace base {
  export type Cases = Table<
    typeof base,
    [
      [args: [path: "lib/util.py"], expected: "util.py"],
      [args: [path: "lib/"], expected: "lib"],
      [args: [path: ""], expected: ""],
    ]
  >;
}

declare namespace join {
  export type Joins = Expect<
    Invoke<typeof join, [a: "/lib/", b: "/sub", c: "x.py"]>,
    "=",
    "lib/sub/x.py"
  >;
}

declare namespace index {
  /** every live entry has a path, built from its ancestry */
  export type Paths = Expect<
    Invoke<typeof pathsOf, []>,
    "=",
    ["lib", "lib/sub", "lib/sub/deep.py", "main.py"]
  >;

  /** a deleted folder takes its contents' paths with it: they keep their rows, not their path */
  export type DeletedFolderHidesContents = Expect<
    Invoke<typeof pathsOf, [deleted: ["sub"]]>,
    "=",
    ["lib", "main.py"]
  >;

  /**
   * An entry whose parent this client never saw is listed AT THE ROOT, under
   * its own name. That is what the walk does today: it stops at the first
   * ancestor it cannot find, and the guard after it (`names.length <
   * seen.size`) cannot fire, because both grow together. Pinned here so a
   * change to it is a decision rather than an accident.
   */
  export type Orphan = Expect<
    Invoke<typeof pathsOf, [deleted: [], orphan: true]>,
    "includes",
    "orphan.py"
  >;

  /**
   * Two folders that name each other as parent do not hang the walk: it stops
   * at the first entry it has already seen, so each gets a path through the
   * other once.
   */
  export type Cycle = Expect<
    Invoke<typeof pathsOf, [deleted: [], orphan: false, cycle: true]>,
    "=",
    ["a/b", "b/a", "lib", "lib/sub", "lib/sub/deep.py", "main.py"]
  >;

  /** `at` normalizes what it is asked */
  export type At = Expect<Invoke<typeof idAt, [path: "/lib//sub/"]>, "=", "sub">;

  /** `of` is the reverse */
  export type Of = Expect<Invoke<typeof entryAt, [id: "deep"]>, "=", "lib/sub/deep.py">;

  /** children of a folder, and of the root ("") */
  export type Under = [
    Expect<Invoke<typeof childrenOf, [path: "lib"]>, "=", ["sub"]>,
    Expect<Invoke<typeof childrenOf, [path: ""]>, "=", ["lib", "main"]>,
    Expect<Invoke<typeof childrenOf, [path: "nowhere"]>, "=", []>,
  ];
}
