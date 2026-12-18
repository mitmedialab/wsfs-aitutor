/**
 * What `paths.ts`'s tests call: a small tree, and its index read back as
 * plain values. Imported by `paths.ts` as a type only, so never by a build.
 */
import type { Metadata } from "./contract";
import { index } from "./paths";

export const entry = (
  id: string,
  name: string,
  parent: string | null,
  type: "file" | "folder" = "file",
  deleted = false,
): Metadata =>
  ({
    id,
    name,
    parent,
    type,
    deleted,
    name_version: id,
    parent_version: id,
    deleted_version: id,
    content_version: type === "file" ? id : null,
  }) as Metadata;

/** `main.py` beside `lib/sub/deep.py`, and whatever a test adds. */
const tree = (deleted: string[] = [], orphan = false, cycle = false) => {
  const all = [
    entry("main", "main.py", null),
    entry("lib", "lib", null, "folder"),
    entry("sub", "sub", "lib", "folder"),
    entry("deep", "deep.py", "sub"),
    ...(orphan ? [entry("orphan", "orphan.py", "never-seen")] : []),
    ...(cycle
      ? [entry("a", "a", "b", "folder"), entry("b", "b", "a", "folder")]
      : []),
  ].map((one) => (deleted.includes(one.id) ? { ...one, deleted: true } : one));
  return new Map(all.map((one) => [one.id, one]));
};

export const pathsOf = (deleted: string[] = [], orphan = false, cycle = false) =>
  index(tree(deleted, orphan, cycle)).paths().sort();

export const idAt = (path: string) => index(tree()).at(path)?.id;

export const entryAt = (id: string) => index(tree()).of(id);

export const childrenOf = (path: string) =>
  index(tree())
    .under(path)
    .map((one) => one.id)
    .sort();
