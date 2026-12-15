/**
 * What `confirmed.ts`'s tests call: one entry, and what one event does to it.
 * Imported by `confirmed.ts` as a type only.
 */
import { applied, empty, snapshot } from "./confirmed";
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
  }) as Metadata;

const event = (type: StreamEvent["type"], value: unknown, id = "E-1") =>
  ({ type, id, transaction: "TX-9", value }) as unknown as StreamEvent;

/** `E-1` after one event of `type` carrying `value` (a create brings `value` whole). */
export const afterEvent = (type: StreamEvent["type"], value: unknown) => {
  const map = snapshot([one()]);
  if (type === "create") {
    const born = { ...one(), ...(value as object) } as Metadata;
    return applied(map, event("create", born, born.id)).get(born.id);
  }
  return applied(map, event(type, value)).get("E-1");
};

export const untouched = () => {
  const before = snapshot([one()]);
  applied(before, event("name", "two.py"));
  return {
    previousStillSays: before.get("E-1")?.name,
    unknownEntryIsSameMap: applied(before, event("name", "x", "NEVER-SEEN")) === before,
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
