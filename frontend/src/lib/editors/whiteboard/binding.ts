/**
 * Keeping a tldraw store and a board's text saying the same thing.
 *
 * Two small functions, each doing one job and returning its own undo:
 *
 *   bindStore     the document: shapes, pages, assets -- as records in the
 *                 file's JSON text (`text-records.ts`). Persistent, shared.
 *   bindPresence  cursors and selections. Live only, never stored.
 */
import {
  InstancePresenceRecordType,
  computed,
  createPresenceStateDerivation,
  react,
  type SerializedSchema,
  type TLInstancePresence,
  type TLRecord,
  type TLStore,
} from "tldraw";
import type { Json } from "../../json/parse";
import { colorOf } from "../people";
import type { TextRecords } from "./text-records";

/**
 * Put records into the store, leaving out any tldraw refuses.
 *
 * One record tldraw cannot validate -- typed by hand into the board's text,
 * written by an older version of this code, or by a client with a bug --
 * would otherwise make every load of the board throw, and the board would
 * never open again. Skipping it loses that one shape; the rest of the board
 * is still there.
 */
function putSafely(store: TLStore, records: TLRecord[]) {
  try {
    store.put(records);
  } catch {
    for (const record of records) {
      try {
        store.put([record]);
      } catch (reason) {
        console.warn("[board] skipped a record tldraw refused", record.id, reason);
      }
    }
  }
}

/**
 * Make `store` show what the board's text holds, then keep the two in step.
 *
 * At the start the text wins: if it is a board, the store is replaced with
 * it. An empty file is started as a board holding the store's own starting
 * records (the empty page tldraw begins with). Text that is something else
 * entirely is left alone -- the store keeps its empty page, and nothing done
 * on it is written until the text is a board again.
 *
 * RECORDS FROM AN OLDER TLDRAW are brought up to date as they are read, by
 * the schema the file says it was written with; and once, on opening, the
 * file itself is rewritten in the current schema -- record by record, so
 * only what a migration actually changed is touched.
 */
export function bindStore(store: TLStore, records: TextRecords<TLRecord>, readonly = false): () => void {
  const current = store.schema.serialize();
  const types = store.schema.types as Record<string, { scope?: string } | undefined>;
  const isDocument = (record: TLRecord) => types[record.typeName]?.scope === "document";
  /** Records as the current tldraw has them, from whatever schema the text says. */
  const upgrade = (list: TLRecord[]): TLRecord[] => {
    const fileSchema = records.schema as SerializedSchema | undefined;
    if (fileSchema === undefined || JSON.stringify(fileSchema) === JSON.stringify(current)) return list;
    return list.flatMap((record) => {
      const migration = store.schema.migratePersistedRecord(record, fileSchema);
      if (migration.type === "success") return [migration.value as TLRecord];
      console.warn("[board] could not bring a record up to date", record.id, migration.reason);
      return [];
    });
  };

  if (records.reading.status === "empty") {
    if (!readonly) records.begin(current as unknown as Json, store.allRecords().filter(isDocument));
  } else if (records.reading.status === "board" && records.size > 0) {
    const all = upgrade(records.all());
    store.mergeRemoteChanges(() => {
      store.clear();
      putSafely(store, all);
    });
    const fileSchema = records.schema;
    if (!readonly && JSON.stringify(fileSchema) !== JSON.stringify(current))
      records.write((writer) => {
        for (const record of all) writer.put(record);
        writer.schema(current as unknown as Json);
      });
  }

  /** Put back what the text says about records a write was refused for. */
  const restore = (ids: string[]) =>
    store.mergeRemoteChanges(() => {
      const putRecords: TLRecord[] = [];
      const removedIds: TLRecord["id"][] = [];
      for (const id of ids) {
        const record = records.get(id);
        if (record) putRecords.push(record);
        else if (store.has(id as TLRecord["id"])) removedIds.push(id as TLRecord["id"]);
      }
      if (removedIds.length) store.remove(removedIds);
      if (putRecords.length) putSafely(store, upgrade(putRecords));
    });

  /**
   * Store -> text: what this person did -- written AT ONCE, in the same
   * call as the change. tldraw tells `store.listen` listeners on the next
   * frame; a keystroke written that late could meet somebody else's
   * change arriving in between, which puts the text's version (without the
   * keystroke) into the store, and the late write then sends a record made
   * before theirs, taking their change out. Both people lose a character.
   * Side effects run inside the change itself, so there is no between.
   */
  const pending = new Map<string, TLRecord | undefined>();
  const note = (record: TLRecord, now: TLRecord | undefined, source: "user" | "remote") => {
    if (source === "user" && isDocument(record)) pending.set(record.id, now);
  };
  const flush = () => {
    if (pending.size === 0) return;
    const batch = [...pending];
    pending.clear();
    const { refusedIds } = records.write((writer) => {
      for (const [id, record] of batch) {
        if (record) writer.put(record);
        else writer.delete(id);
      }
    });
    // After this: the store is still finishing the change it reported.
    if (refusedIds.length > 0) queueMicrotask(() => restore(refusedIds));
  };
  const effects = store.sideEffects;
  const stops = Object.entries(types)
    .filter(([, type]) => type?.scope === "document")
    .flatMap(([typeName]) => [
      effects.registerAfterCreateHandler(typeName as TLRecord["typeName"], (record, source) => note(record, record, source)),
      effects.registerAfterChangeHandler(typeName as TLRecord["typeName"], (_, next, source) => note(next, next, source)),
      effects.registerAfterDeleteHandler(typeName as TLRecord["typeName"], (record, source) => note(record, undefined, source)),
    ]);
  stops.push(effects.registerOperationCompleteHandler(flush));

  /**
   * And on the next frame, as before, for whatever the side effects did
   * not see (they are off while a snapshot loads): the store as it is
   * NOW, not as the change said -- by now that may be older than the text.
   * Mostly what was already written, which writes nothing.
   */
  const stopListening = store.listen(
    ({ changes }) => {
      const { refusedIds } = records.write((writer) => {
        for (const id of [...Object.keys(changes.added), ...Object.keys(changes.updated)]) {
          const now = store.get(id as TLRecord["id"]);
          if (now) writer.put(now);
        }
        for (const id of Object.keys(changes.removed)) if (!store.has(id as TLRecord["id"])) writer.delete(id);
      });
      if (refusedIds.length > 0) queueMicrotask(() => restore(refusedIds));
    },
    { source: "user", scope: "document" },
  );

  // Text -> store: what everybody else did, and whatever was typed into the text.
  const stopWatching = records.subscribe(({ putRecords, removedIds }) => {
    store.mergeRemoteChanges(() => {
      const presentIds = (removedIds as TLRecord["id"][]).filter((id) => store.has(id));
      if (presentIds.length) store.remove(presentIds);
      if (putRecords.length) putSafely(store, upgrade(putRecords));
    });
  });

  return () => {
    for (const stop of stops) stop();
    stopListening();
    stopWatching();
  };
}

/** The part of a y-protocols awareness this needs. */
export type Awareness = {
  doc: { clientID: number };
  setLocalStateField(field: string, value: never): void;
  getStates(): Map<number, unknown>;
  on(event: "update", listener: (...args: any[]) => void): void;
  off(event: "update", listener: (...args: any[]) => void): void;
};

/**
 * Show each person's cursor and selection to everybody else in the room,
 * over its awareness, and theirs here. Returns how to stop. Each client's
 * Yjs id is the id of its presence record, so one that leaves takes its
 * record with it.
 */
export function bindPresence(
  store: TLStore,
  awareness: Awareness,
  user: { id: string; name: string },
): () => void {
  const self = awareness.doc.clientID;
  const preferences = computed("userPreferences", () => ({
    id: user.id,
    name: user.name,
    // The same as in the board's text, beside it (`../people.ts`).
    color: colorOf(self),
  }));
  const ours = createPresenceStateDerivation(
    preferences,
    InstancePresenceRecordType.createId(String(self)),
  )(store);

  let frame = 0;
  const stopSending = react("send presence", () => {
    const presence = ours.get() ?? null;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() =>
      awareness.setLocalStateField("presence", presence as never),
    );
  });

  const onAwarenessUpdate = ({
    added,
    updated,
    removed,
  }: {
    added: number[];
    updated: number[];
    removed: number[];
  }) => {
    const states = awareness.getStates() as Map<
      number,
      { presence?: TLInstancePresence }
    >;
    const presences: TLInstancePresence[] = [];
    for (const client of [...added, ...updated]) {
      if (client === self) continue;
      const presence = states.get(client)?.presence;
      if (presence) presences.push(presence);
    }
    const removedIds = removed.map((client) =>
      InstancePresenceRecordType.createId(String(client)),
    );
    store.mergeRemoteChanges(() => {
      if (removedIds.length) store.remove(removedIds);
      if (presences.length) store.put(presences);
    });
  };
  awareness.on("update", onAwarenessUpdate);
  // Whoever was here before this board was.
  onAwarenessUpdate({ added: [...awareness.getStates().keys()], updated: [], removed: [] });

  return () => {
    stopSending();
    // Or the cursor is sent once more, and stays in everybody's board.
    cancelAnimationFrame(frame);
    awareness.off("update", onAwarenessUpdate);
    awareness.setLocalStateField("presence", null as never);
  };
}
