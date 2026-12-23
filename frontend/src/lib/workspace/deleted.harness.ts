/** What the tests in `deleted.ts` run: a workspace's entries, some of them deleted. */
import { index as indexOf } from "../wsfs/paths";
import type { Metadata } from "../wsfs/contract";
import { bringBack, listDeleted } from "./deleted";

/** A transaction minted then, as `mint` makes one: its time first. */
const mintedAt = (when: string) => {
  const time = Date.parse(when).toString(16).padStart(12, "0");
  return `${time.slice(0, 8)}-${time.slice(8)}-7aaa-8aaa-aaaaaaaaaaaa`;
};

/** Every one was last written to at the same moment, which says nothing about when it was deleted. */
const entryOf = (id: string, name: string, parent: string | null, deletedAt?: string): Metadata => ({
  id,
  name,
  parent,
  type: name.includes(".") ? "file" : "folder",
  ...(deletedAt !== undefined && { deleted: true }),
  name_version: id,
  parent_version: id,
  deleted_version: deletedAt === undefined ? id : mintedAt(deletedAt),
  content_version: null,
  modified_at: { minted_at: null, accepted_at: "2026-01-01T00:00:00Z", offset: null },
});

const entries = () =>
  new Map(
    [
      entryOf("BEFORE", "before.py", "SRC", "2026-01-02T00:00:00Z"),
      entryOf("SRC", "src", null, "2026-01-04T00:00:00Z"),
      entryOf("WITH", "with.py", "SRC"),
      entryOf("OLD", "old.py", null, "2026-01-03T00:00:00Z"),
      entryOf("NEW", "old.py", null),
    ].map((entry) => [entry.id, entry]),
  );

export const listed = () => listDeleted(entries()).map(({ path, at }) => `${path} on ${at?.toISOString().slice(0, 10)}`);

/** `old.py` asked for, and the answer and then the stream's word of it arriving, or the refusal. */
export const bringBackFrom = async (answer: "accepted" | "refused") => {
  const view = entries();
  const watchers = new Set<() => void>();
  const workspace = {
    entries: () => view,
    index: () => indexOf(view),
    watch: (watcher: () => void) => (watchers.add(watcher), () => watchers.delete(watcher)),
    undelete: async (id: string) => {
      if (answer === "refused") return { rejected: true, reason: "this workspace is read-only for you" };
      setTimeout(() => {
        view.set(id, { ...view.get(id)!, deleted: false, name: "old (2).py" });
        watchers.forEach((watcher) => watcher());
      });
      return { rejected: false };
    },
  };
  return bringBack(workspace as never, "OLD").catch((reason: Error) => `threw: ${reason.message}`);
};
