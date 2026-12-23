/**
 * What was deleted from a workspace, and the way back.
 *
 * The workspace keeps a deleted entry, with its name and the folder it was in
 * (`entries()` holds it with `deleted: true`), so the list needs nothing from
 * the server. `DeletedFiles.svelte` draws it, and the notice that an open file
 * was deleted offers the same way back.
 */
import type { Workspace } from "../wsfs";
import type { Metadata } from "../wsfs/contract";
import { readMintTime } from "../wsfs/minted";
import { pathInWorkspace, sanitizeForTree, type Id, type Path } from "./tree-paths";

/** One thing that was deleted. A folder is one, whatever was in it. */
export type Deleted = {
  id: Id;
  /** Where it was, as the tree spells it: a folder's ends in `/`. */
  path: Path;
  /**
   * When, by the clock of whoever deleted it, read out of the deletion's own
   * transaction. Not `modified_at`, which stays as it was when a deletion
   * arrives on the stream.
   */
  at: Date | undefined;
};

/** Everything deleted, the latest first. What is in a deleted folder comes back with it, and is not listed. */
export const listDeleted = (entries: ReadonlyMap<Id, Metadata>): Deleted[] => {
  const pathOf = (entry: Metadata): string => {
    const names: string[] = [];
    const seen = new Set<Id>();
    for (let at: Metadata | undefined = entry; at && !seen.has(at.id); at = entries.get(at.parent ?? "")) {
      seen.add(at.id);
      names.unshift(at.name);
    }
    return names.join("/");
  };
  return [...entries.values()]
    .filter((entry) => entry.deleted)
    .map((entry) => ({
      id: entry.id,
      path: sanitizeForTree(pathOf(entry), entry.type === "folder"),
      at: readMintTime(entry.deleted_version),
    }))
    .sort((left, right) => (right.at?.getTime() ?? 0) - (left.at?.getTime() ?? 0));
};

/** Long enough for the workspace's stream to say what the server has answered. */
const PATIENCE_MS = 10_000;

/**
 * Bring `entry` back, and answer with where it is once this page shows it:
 * under another name if its own was taken since, at the top level if its
 * folder is gone too. Undefined if the page has not heard by `PATIENCE_MS`,
 * though it is back. Throws if the server refuses, or can't be reached.
 */
export const bringBack = async (
  workspace: Pick<Workspace, "undelete" | "entries" | "index" | "watch">,
  entry: Id,
): Promise<Path | undefined> => {
  const answer = await workspace.undelete(entry);
  if (answer.rejected) throw new Error(answer.reason);
  const find = () => pathInWorkspace(workspace, entry);
  return (
    find() ??
    new Promise((resolve) => {
      const settle = () => (stop(), clearTimeout(timer), resolve(find()));
      const stop = workspace.watch(() => find() !== undefined && settle());
      const timer = setTimeout(settle, PATIENCE_MS);
    })
  );
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `deleted.harness.ts`.
import type { Expect, Invoke } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { bringBackFrom, listed } from "./deleted.harness";

declare namespace listDeleted {
  /** The latest first, each where it was; what went with a folder is not listed, and what went before it is. */
  export type LatestFirst = Expect<Invoke<typeof listed, []>, "=", [
    "src/ on 2026-01-04",
    "old.py on 2026-01-03",
    "src/before.py on 2026-01-02",
  ]>;
}

declare namespace bringBack {
  /** Where it is, once the stream has said so. */
  export type AnswersWithThePath = Expect<Invoke<typeof bringBackFrom, [answer: "accepted"]>, "=", "old (2).py">;
  /** A refusal is thrown, with the server's words. */
  export type RefusalsAreSaid = Expect<
    Invoke<typeof bringBackFrom, [answer: "refused"]>,
    "=",
    "threw: this workspace is read-only for you"
  >;
}
