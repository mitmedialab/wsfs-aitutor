/**
 * What `confirmed.ts`'s tests call: one entry, and what one event does to it.
 * Imported by `confirmed.ts` as a type only.
 */
import { applyEvent, empty, snapshot } from "./confirmed";
import type { Metadata, StreamEvent } from "./contract";

const one = (id = "E-1", name = "one.py"): Metadata =>
  ({
    id,
    name,
    type: "file",
    parent: null,
    name_version: "V-1",
    parent_version: "V-1",
    deleted_version: "V-1",
    content_version: "V-1",
    document: "D-0",
  }) as Metadata;

const event = (type: StreamEvent["type"], value: unknown, id = "E-1", document?: string) =>
  ({ type, id, transaction: "TX-9", value, document }) as unknown as StreamEvent;

/** `E-1` after one event of `type` carrying `value` (a create brings `value` whole). */
export const afterEvent = (type: StreamEvent["type"], value: unknown, document?: string) => {
  const map = snapshot([one()]);
  if (type === "create") {
    const newEntry = { ...one(), ...(value as object) } as Metadata;
    return applyEvent(map, event("create", newEntry, newEntry.id)).get(newEntry.id);
  }
  return applyEvent(map, event(type, value, "E-1", document)).get("E-1");
};

export const applyWithoutMutating = () => {
  const before = snapshot([one()]);
  applyEvent(before, event("name", "two.py"));
  return {
    previousStillSays: before.get("E-1")?.name,
    unknownEntryIsSameMap: applyEvent(before, event("name", "x", "NEVER-SEEN")) === before,
  };
};

export const snapshotOf = (ids: string[]) => {
  const map = snapshot(ids.map((id) => ({ ...one(id), deleted: id === "GONE" })));
  return {
    ids: [...map.keys()],
    tombstoneKept: map.get("GONE")?.deleted === true,
    emptyIsEmpty: empty().size === 0,
  };
};
