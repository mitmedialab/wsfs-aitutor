/**
 * A server for the tests that JUDGES as the real one does (`backend/wsfs/service.py`):
 * a transaction it has is answered again and applied once, a write is refused
 * unless it follows the version the file is at, and each one applied comes back on
 * the stream. A save is kept to the letter, as a version if it follows the one the
 * file is at and beside the file otherwise. A file's document is bytes to it: only
 * Hocuspocus reads one (`documents`), and says what it says. What is written whole
 * over a file that has one is a version at once, and waits for Hocuspocus to make
 * the same change in the document; until it has, every save is kept beside the file.
 *
 * `workspace.harness.ts` has the simpler one, which accepts everything, and so
 * can't tell a write made from the wrong version.
 */
import * as Y from "yjs";
import { lineFeeds } from "../line-ends";
import { seedOf } from "../workspace/seed";
import { fromBase64, toBase64 } from "./bytes";
import { ID_TAKEN, OTHER_DOCUMENT, type Delete, type ExecutionRequest, type Metadata, type OpenedDocument, type Origin, type Response, type Save, type SnapshotRequest, type StreamEvent, type SubmittedRequest, type Write } from "./contract";
import { deltaBetween, editsFor, type Edit } from "./delta";
import type { StreamListener, Transport } from "./transport";

type Version = { id: string; text: string; by: string; origin: Origin; mime?: string };
/**
 * What Hocuspocus has not said it has of a document: what a browser handed in, or
 * that the version `after` was written whole over `base`.
 */
export type Waiting = { key: string; since: number } & ({ kind: "update"; update: Uint8Array } | { kind: "write"; base: string; after: string });
type WaitingWrite = Extract<Waiting, { kind: "write" }>;
/** `state`: none while it is still as it began. `owedSince`: since when Hocuspocus is to look at it. `loader`: who loaded it last, and alone may store it. */
type Row = { name: string; seed: string; state?: Uint8Array; revision: number; waiting: Waiting[]; owedSince?: number; loader?: string };
type File = { id: string; name: string; versions: Version[]; row?: Row; deletedBy?: string };
/** `at`: how much it has had of all that was announced. */
type Listening = { listener: StreamListener; isHeld: boolean; at: number };

/** `includes`: the newest version that a document has which has all that was ever stored of it and every update listed here. */
export type Listed = { updates: Waiting[]; includes: string | null };
/** What Hocuspocus is given of a document that it doesn't have open. `isUntouched`: it is still as it began. */
export type Loaded = Listed & { state: Uint8Array; isUntouched: boolean; revision: number };
/**
 * What Hocuspocus says of one. `quiet`: nobody has typed for a moment, so the file is
 * to say so. `absorbed`: the updates it has, by their keys. `wrote`: the one write that it has.
 * `loader`: the name it loaded this under.
 */
export type Said = { state: Uint8Array; text: string; revision: number; absorbed: string[]; quiet: boolean; wrote: string | null; loader: string };
/** Hocuspocus, as the server tells things to it: there is something for it to take in. */
export type Host = { pull: (entry: string, document: string) => void };

export const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

const AT = { minted_at: null, offset: null, accepted_at: "2026-01-01T00:00:00Z" };
const NOTHING = toBase64(new Uint8Array([0, 0]));
/** Whose a version is that Hocuspocus made of what everybody typed. */
const NOBODY = "nobody";
/** How long something waits before Hocuspocus must have missed being told of it, in ms. */
const MISSED_MS = 5_000;
/** `LONGEST_UPDATE` in `backend/wsfs/service.py`. */
const LONGEST_UPDATE = 16 * 2 ** 20;
/** Its reasons (`Refusal` in `backend/wsfs/contract.py`) that nothing in the app looks for. */
const READ_ONLY = "this workspace is read-only for you";
const DELETED = "entry was deleted";
const NOT_AN_UPDATE = "this save can't be read";

export const makeEdits = (doc: Y.Doc, edits: Edit[]) =>
  doc.transact(() => {
    const shared = doc.getText("content");
    for (const edit of edits)
      if ("insert" in edit) shared.insert(edit.at, edit.insert);
      else shared.delete(edit.at, edit.remove);
  });
const updatesIn = (waiting: Waiting[]) => waiting.flatMap((one) => (one.kind === "update" ? [one.update] : []));
/** The document with what browsers handed in, and without what was written whole over the file and waits. */
export const documentFrom = ({ state, updates }: Pick<Loaded, "state" | "updates">): Y.Doc => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  for (const update of updatesIn(updates)) applyIfReadable(doc, update);
  return doc;
};
/** Whether it could be read. */
export const applyIfReadable = (doc: Y.Doc, update: Uint8Array, origin?: unknown): boolean => {
  try {
    return Y.applyUpdate(doc, update, origin), true;
  } catch {
    return false;
  }
};

/** `next`, which was made from `base`, where it says `says` by now: what differs is put where it was, and nothing else is touched. */
const merged = (says: string, base: string, next: string): string => {
  let first = 0;
  while (first < Math.min(base.length, next.length) && base[first] === next[first]) first += 1;
  let last = 0;
  while (last < Math.min(base.length, next.length) - first && base.at(-1 - last) === next.at(-1 - last)) last += 1;
  /** Where each character of `base` that is still there is in `says`. */
  const kept = new Map<number, number>();
  let [from, to] = [0, 0];
  const keep = (count: number) => {
    for (let n = 0; n < count; n += 1) kept.set(from++, to++);
  };
  for (const one of deltaBetween(base, says)) {
    if ("retain" in one) keep(one.retain);
    else if ("insert" in one) to += one.insert.length;
    else from += one.delete.length;
  }
  keep(base.length - from);
  let before = first - 1;
  while (before >= 0 && !kept.has(before)) before -= 1;
  const at = first === base.length ? says.length : before < 0 ? 0 : kept.get(before)! + 1;
  const gone = new Set(Array.from({ length: base.length - last - first }, (_, n) => kept.get(first + n)));
  const without = (piece: string, start: number) => piece.split("").filter((_, n) => !gone.has(start + n)).join("");
  return without(says.slice(0, at), 0) + next.slice(first, next.length - last) + without(says.slice(at), at);
};

/** The version of that number of the file, made by no page. It ends as a real one does, in eight hexadecimal digits that are its own: a document that begins there has its client id from those. */
const idOf = (name: string, version: number, count = 0) => {
  let digits = 2 ** 31 - 1;
  for (const letter of `${name} ${version} ${count}`) digits = Math.imul(digits ^ letter.charCodeAt(0), 16_777_619) >>> 0;
  return `V-${version}-${name}-${digits.toString(16).padStart(8, "0")}`;
};

/** A workspace with these files. Each one's id is its name after `E-`. */
export const judgingServer = (starters: Record<string, string>) => {
  const files = new Map<string, File>();
  for (const [name, text] of Object.entries(starters))
    files.set(`E-${name}`, { id: `E-${name}`, name, versions: [{ id: idOf(name, 1), text, by: "starter", origin: "program" }] });
  /**
   * What it was given and did not make a file's content, by its transaction AND WHO SENT
   * IT: the first of each, which is what that id reads back as to them, and to nobody else,
   * unless it was applied (`spent.py`). `isDeclined`: it was refused, so sent again it is judged again.
   */
  const beside = new Map<string, { transaction: string; id: string; by: string; text: string; isDeclined: boolean }>();
  const keptAs = (transaction: string, by: string) => `${transaction} ${by}`;
  /** Who may only read by now, though their page was opened to write. */
  const readers = new Set<string>();
  /** The versions that can't be read back. */
  const damaged = new Set<string>();
  /** The text of every one it ever had, whatever became of the file. */
  const everHad = new Map([...files.values()].map(({ versions: [first] }) => [first!.id, first!.text]));
  /** Where each came from. */
  const origins = new Map<string, Origin>();
  /** What an author finds in the file's history and not in the file: drafts, and what was refused. Their saves kept beside the file are there too, and not here. */
  const refused: string[] = [];
  const streams = new Set<Listening>();
  /** All that was announced. A token is how much of it the snapshot shows, and its stream begins there. */
  const announced: StreamEvent[] = [];
  let count = 0;
  /**
   * The answer to what is done now is lost, and so is the word of it to the streams:
   * the commit landed and its own answer didn't. Whoever asked asks again, and the
   * streams are told then, or with the next thing announced (`_tell_again` in
   * `backend/wsfs/main.py`).
   */
  const losing = { next: (): boolean => false, now: false };
  const losingAnswers = <T>(work: () => T): T => {
    losing.now = losing.next();
    try {
      const answer = work();
      if (losing.now) throw new Error("answer lost");
      return answer;
    } finally {
      losing.now = false;
    }
  };

  const named = (name: string) => [...files.values()].find((one) => one.name === name)!;
  const head = (file: File) => file.versions.at(-1)!;
  const metadata = (file: File) =>
    ({
      id: file.id, type: "file", name: file.name, parent: null, deleted: file.deletedBy !== undefined, document: file.row?.name ?? null,
      name_version: "N", parent_version: "P", deleted_version: file.deletedBy ?? file.versions[0]!.id, content_version: head(file).id, modified_at: AT,
    }) as Metadata;
  const announce = (file: File, type: "write" | "create" | "delete") => {
    const { id, by, origin } = head(file);
    const event = (
      type === "delete"
        ? { type, transaction: file.deletedBy ?? `BACK-${(count += 1)}`, id: file.id, value: file.deletedBy !== undefined, at: AT }
        : { type, transaction: id, id: file.id, value: type === "create" ? metadata(file) : id, at: AT, document: file.row?.name ?? null, user: origin === "merge" ? null : by }
    ) as StreamEvent;
    announced.push(event);
    if (!losing.now) tellStreams();
  };
  /** Each stream, of what it has yet to hear. */
  const tellStreams = () => {
    for (const one of streams) while (!one.isHeld && one.at < announced.length) one.listener.event(announced[one.at++]!);
  };
  const append = (file: File, version: Version) => {
    file.versions.push(version);
    everHad.set(version.id, version.text);
    origins.set(version.id, version.origin);
    announce(file, "write");
  };
  const nextId = (file: File) => idOf(file.name, file.versions.length + 1, (count += 1));

  /** The file's document, begun if it has none. Nothing, for a file of bytes. */
  const rowOf = (file: File): Row | undefined => {
    if (head(file).mime) return undefined;
    return (file.row ??= { name: head(file).id, seed: head(file).text, revision: 0, waiting: [] });
  };
  const oldestWrite = (row: Row) => row.waiting.find((one): one is WaitingWrite => one.kind === "write");
  /** Never used twice, also not after a backup was put back. */
  const nextKey = () => `K-${(count += 1)}`;
  const owe = (row: Row) => void (row.owedSince ??= Date.now());
  const listedOf = (file: File, row: Row): Listed => ({
    updates: [...row.waiting],
    includes: file.deletedBy !== undefined ? null : (oldestWrite(row)?.base ?? head(file).id),
  });
  const loadedFrom = (file: File, row: Row): Loaded => ({
    ...listedOf(file, row), state: row.state ?? seedOf(row.name, row.seed), isUntouched: row.state === undefined, revision: row.revision,
  });
  /** Hocuspocus, as it asks things of the server (`/internal` in the real one). */
  const documents = {
    /** `loader`: whoever says one has the document from now on. Only asking what waits says none. */
    load: (entry: string, document: string, loader?: string): Loaded | "over" => {
      const file = files.get(entry);
      const row = file && (file.row !== undefined || head(file).id === document) ? rowOf(file) : undefined;
      if (row?.name !== document) return "over";
      if (loader !== undefined) row.loader = loader;
      return loadedFrom(file!, row);
    },
    /** What the write that made `after` of `base` changes in the document, which says `text` now. Nothing is written. */
    merge: (entry: string, { text, base, after }: { text: string; base: string; after: string }): Edit[] | "over" | "unreadable" => {
      if (damaged.has(base) || damaged.has(after)) return "unreadable";
      const [before, written] = [base, after].map((id) => files.get(entry)?.versions.find((one) => one.id === id && !one.mime));
      if (before === undefined || written === undefined) return "over";
      return editsFor(deltaBetween(text, merged(text, lineFeeds(before.text), lineFeeds(written.text))));
    },
    /**
     * Store what it says, and let go of what that has, by its key. Nothing of it, if
     * somebody else has loaded the document since (`superseded`), or something newer is stored. Answers all that waits after that. No version is made
     * of it while anything does, nor of a deleted file.
     */
    put: (entry: string, document: string, { state, text, revision, absorbed, quiet, wrote, loader }: Said): Listed | "over" | "superseded" => losingAnswers(() => {
      const file = files.get(entry);
      const row = file?.row;
      if (file === undefined || row?.name !== document) return "over";
      if (row.loader !== loader) return "superseded";
      if (revision > row.revision) {
        Object.assign(row, { state, revision });
        row.waiting = row.waiting.filter(({ kind, key }) => (kind === "update" ? !absorbed.includes(key) : key !== wrote));
        if (!quiet) row.owedSince = Date.now();
        else if (row.waiting.length === 0 && file.deletedBy === undefined) {
          row.owedSince = undefined;
          if (text !== lineFeeds(head(file).text)) append(file, { id: nextId(file), text, by: NOBODY, origin: "merge" });
          else if (head(file).origin === "merge" && !losing.now) tellStreams();
        }
      }
      return listedOf(file, row);
    }),
    /** What it has owed a look for so long that it must have missed being told, or failed. */
    waiting: () => [...files.values()].flatMap(({ id, row, deletedBy }) => {
      const sinces = deletedBy === undefined && row ? [row.owedSince ?? Infinity, ...row.waiting.map(({ since }) => since)] : [];
      const since = Math.min(...sinces, Infinity);
      return Date.now() - since > MISSED_MS ? [{ entry: id, name: row!.name, since }] : [];
    }),
  };

  /**
   * Hocuspocus for a test that isn't about it, which has nothing open. What was
   * written whole it makes in the document, as soon as it is told, and the file
   * says what comes of it. What browsers hand in stays with the server.
   */
  let host: Host = {
    pull: (entry, document) => {
      for (;;) {
        const loader = nextKey();
        const loaded = documents.load(entry, document, loader);
        const write = loaded === "over" ? undefined : loaded.updates.find((one): one is WaitingWrite => one.kind === "write");
        if (loaded === "over" || write === undefined) return;
        const doc = documentFrom(loaded);
        const says = () => doc.getText("content").toString();
        const edits = documents.merge(entry, { ...write, text: says() });
        if (typeof edits !== "string") makeEdits(doc, edits);
        const absorbed = loaded.updates.flatMap(({ kind, key }) => (kind === "update" ? [key] : []));
        documents.put(entry, document, { state: Y.encodeStateAsUpdate(doc), text: says(), revision: loaded.revision + 1, absorbed, quiet: true, wrote: write.key, loader });
      }
    },
  };
  /** Once this is committed. Nobody waits for that. */
  const tellHost = (file: File) => {
    const { row } = file;
    if (row) setTimeout(() => host.pull(file.id, row.name), 20);
  };

  /** Text written whole over the file: a version at once, whoever can be reached. If the file has a document, that has yet to be given it. */
  const writeText = (file: File, id: string, text: string, by: string, origin: Origin): void => {
    if (file.row) owe(file.row);
    file.row?.waiting.push({ key: nextKey(), since: Date.now(), kind: "write", base: head(file).id, after: id });
    append(file, { id, text, by, origin });
    tellHost(file);
  };

  /** Each snapshot it has, and which version of each file it names: also one it never got. */
  const snapshots = new Map<string, Map<string, string | null>>();
  /** Who took each, and who made each run. */
  const recordedBy = new Map<string, string>();
  /** Each snapshot refused because it had none of the files that it names. */
  const snapshotsOfNothing = new Set<string>();
  /** Each run it has, and the snapshot it was made against. */
  const runs = new Map<string, string>();

  const originOf = (request: SubmittedRequest): Origin =>
    (request as Save | Write).origin ?? (request.op === "save" ? "typing" : "write");

  const judge = (request: SubmittedRequest, by: string): Response => {
    const { op, transaction, id } = request;
    if (op === "snapshot") {
      if (recordedBy.has(transaction)) return recordedBy.get(transaction) === by ? { rejected: false } : { rejected: true, reason: ID_TAKEN };
      const { entries } = request as SnapshotRequest;
      if (entries.length === 0) return { rejected: true, reason: "a snapshot of nothing describes nothing" };
      const known = entries.filter((one) => files.has(one.id));
      if (known.length === 0) {
        snapshotsOfNothing.add(transaction);
        return { rejected: true, reason: "none of the entries named are in this workspace" };
      }
      recordedBy.set(transaction, by);
      snapshots.set(transaction, new Map(known.map((one) => [one.id, one.content_version ?? null])));
      return { rejected: false };
    }
    if (op === "execute") {
      if (recordedBy.has(transaction)) return recordedBy.get(transaction) === by ? { rejected: false } : { rejected: true, reason: ID_TAKEN };
      const { snapshot } = request as ExecutionRequest;
      if (!snapshots.get(snapshot)?.has(id)) return { rejected: true, reason: "no snapshot of that name" };
      recordedBy.set(transaction, by);
      runs.set(transaction, snapshot);
      return { rejected: false };
    }
    const file = files.get(id);
    if (op === "delete") {
      if (file === undefined) return { rejected: true, reason: "no such entry" };
      if (file.deletedBy === transaction) return { rejected: false };
      const { seen_versions: seen } = request as Delete;
      if (file.deletedBy !== undefined || seen.content_version !== head(file).id) return { rejected: true, reason: "the entry was already updated" };
      file.deletedBy = transaction;
      announce(file, "delete");
      return { rejected: false };
    }
    const { content: sent } = request as Save | Write;
    const said = typeof sent === "string" ? sent : sent.type === "text" ? sent.content : "";
    const kept = beside.get(keptAs(transaction, by));
    const applied = [...files.values()].flatMap((one) => one.versions.filter((version) => version.id === transaction).map((version) => ({ file: one, by: version.by })))[0];
    const keepBeside = (text: string, isInHistory = true, isDeclined = false) => {
      if (isInHistory && kept?.text !== text) refused.push(text);
      beside.set(keptAs(transaction, by), kept ?? { transaction, id, by, text, isDeclined });
      if (applied !== undefined || kept !== undefined) return;
      everHad.set(transaction, text);
      origins.set(transaction, originOf(request));
    };
    /** Kept all the same, and judged again if it is sent again. */
    const decline = (reason: string, text: string, version?: string): Response => {
      keepBeside(text, true, true);
      return { rejected: true, reason, version };
    };
    // Only an id that was applied is everybody's.
    if (applied !== undefined) {
      if (applied.by !== by || applied.file !== file) return decline(ID_TAKEN, said);
      return losing.now || tellStreams(), { rejected: false };
    }
    if (kept !== undefined && (kept.id !== id || kept.text !== said)) return decline(ID_TAKEN, said);
    if (kept?.isDeclined === false) return { rejected: false, draft: true };
    if (op === "create") {
      const { name, content } = request as unknown as { name: string; content: { content: string } };
      if (file !== undefined) return decline(ID_TAKEN, content.content);
      const made: File = { id, name, versions: [{ id: transaction, text: content.content, by, origin: "write" }] };
      files.set(id, made);
      everHad.set(transaction, content.content);
      announce(made, "create");
      return { rejected: false };
    }
    if (op === "save") {
      const { content: text, document, update, content_version } = request as Save;
      if (readers.has(by)) return decline(READ_ONLY, text);
      if (file === undefined) return decline("no such entry", text);
      const row = file.row === undefined && head(file).id !== document ? undefined : rowOf(file);
      const isReadable = update.length <= LONGEST_UPDATE && /^[A-Za-z0-9+/]*={0,2}$/.test(update);
      const handIn = () => void (update !== NOTHING && row!.waiting.push({ key: nextKey(), since: Date.now(), kind: "update", update: fromBase64(update) }));
      if (file.deletedBy !== undefined) {
        // It is in the file once that is back, if it can be read.
        if (row?.name === document && isReadable) handIn();
        return decline(DELETED, text);
      }
      if (row?.name !== document) return decline(OTHER_DOCUMENT, text);
      if (!isReadable) return decline(NOT_AN_UPDATE, text);
      handIn();
      owe(row);
      // While a write waits, whatever it names: its page may have heard of that and not have its words.
      const isNext = oldestWrite(row) === undefined && (content_version === head(file).id || text === head(file).text);
      if (isNext) append(file, { id: transaction, text, by, origin: originOf(request) });
      else keepBeside(text, false);
      // Whatever it says: its page may not have seen all of the version it was made on.
      tellHost(file);
      return isNext ? { rejected: false } : { rejected: false, draft: true };
    }
    if (op !== "write") throw new Error(`not judged here: ${op}`);
    const { content, content_version, draft } = request as Write;
    const text = content.type === "text" ? content.content : "";
    if (draft) return keepBeside(text), { rejected: false, draft: true };
    if (readers.has(by)) return decline(READ_ONLY, text);
    if (file === undefined) return decline("no such entry", text);
    if (file.deletedBy !== undefined) return decline(DELETED, text);
    if (content_version !== head(file).id) return decline("content was already updated", text, head(file).id);
    writeText(file, transaction, text, by, originOf(request));
    return { rejected: false };
  };

  /** One browser's way there. */
  const client = (by = "me") => {
    /** `takesSaves`: a busy server turns single saves away and still answers the rest. */
    const way = { takesSaves: true, answersInitialize: true, mostBytes: Infinity };
    const mine = new Set<Listening>();
    let isHeld = false;
    const transport = {
      initialize: async (_: string, outbox: SubmittedRequest[]) => {
        await tick(1);
        if (!way.answersInitialize) throw new Error("offline");
        if (JSON.stringify({ outbox }).length > way.mostBytes) throw new Error("413");
        const answers = outbox.map((request) => ({ transaction: request.transaction, ...judge(request, by) }));
        return {
          token: String(announced.length),
          entries: [...files.values()].map(metadata),
          applied_transactions: answers.filter(({ rejected }) => !rejected).map(({ transaction }) => transaction),
          beside_transactions: answers.filter((one) => !one.rejected && one.draft).map(({ transaction }) => transaction),
          rejected_transactions: answers.filter(({ rejected }) => rejected),
        };
      },
      submit: async (_: string, request: SubmittedRequest) => {
        await tick(1);
        if (!way.takesSaves) throw new Error("turned away");
        return losingAnswers(() => judge(request, by));
      },
      content: async (_: string, id: string, version: string) => {
        await tick(1);
        if (damaged.has(version)) throw new Error("500");
        // The file's version to everybody, else what they had kept themselves, and never what another person had.
        const kept = beside.get(keptAs(version, by));
        const found = files.get(id)?.versions.find((one) => one.id === version) ?? (kept?.id === id ? ({ text: kept.text } as Version) : undefined);
        if (!found) throw new Error("404");
        if (found.mime) return { kind: "binary", mime: found.mime, bytes: new Uint8Array() };
        return { kind: "text", text: found.text };
      },
      openDocument: async (_: string, id: string): Promise<OpenedDocument> => {
        await tick(1);
        if (!way.answersInitialize) throw new Error("offline");
        const file = files.get(id);
        const row = file && rowOf(file);
        if (row === undefined) throw new Error("404");
        const updates = [...(row.state ? [row.state] : []), ...updatesIn(row.waiting)].map(toBase64);
        // The newest version that this has all of: only Hocuspocus can put a write in it.
        return { document: row.name, version: oldestWrite(row)?.base ?? head(file!).id, seed: row.state ? null : row.seed, updates };
      },
      follow: (_: string, token: string, listener: StreamListener) => {
        const one = { listener, isHeld, at: Number(token) };
        streams.add(one);
        mine.add(one);
        listener.alive();
        while (!isHeld && one.at < announced.length) listener.event(announced[one.at++]!);
        return { close: () => (streams.delete(one), mine.delete(one)) };
      },
      store: async () => undefined,
    } as unknown as Transport;
    return {
      transport,
      way,
      /** The whole connection goes, or comes back. */
      online: (is: boolean) => {
        way.takesSaves = way.answersInitialize = is;
        if (!is) for (const one of [...mine]) one.listener.onFailure(new Error("cut"));
      },
      /** The stream says nothing more, and doesn't end: slower than the answers to requests. */
      holdStream: () => {
        isHeld = true;
        for (const one of mine) one.isHeld = true;
      },
    };
  };

  return {
    client,
    refused,
    everHad,
    origins,
    snapshots,
    snapshotsOfNothing,
    runs,
    documents,
    useHost: (one: Host) => void (host = one),
    /** Whether the next answer is lost, asked at each: see `losing`. */
    loseAnswers: (isNext: () => boolean) => void (losing.next = isNext),
    /** What waits for Hocuspocus has an update among it that nobody can read. */
    spoil: (name: string) => void rowOf(named(name))!.waiting.push({ key: nextKey(), since: Date.now(), kind: "update", update: new Uint8Array([1, 1]) }),
    text: (name: string) => head(named(name)).text,
    versions: (name: string) => named(name).versions.map((one) => one.text),
    versionIds: (name: string) => named(name).versions.map((one) => one.id),
    /** Who made the version it is at. */
    savedBy: (name: string) => head(named(name)).by,
    /** Who made each, the oldest first. */
    authorsOf: (name: string) => named(name).versions.map(({ by }) => by),
    /** How many texts of somebody's it was given that are no version. */
    keptBy: (by: string) => [...beside.values()].filter((one) => one.by === by).length,
    /** The name of the file's document, or of the one it would begin. */
    documentName: (name: string) => named(name).row?.name ?? head(named(name)).id,
    /** All it has of that document. */
    document: (name: string) => documentFrom(loadedFrom(named(name), rowOf(named(name))!)),
    /** What the file is at can't be read any more. */
    damage: (name: string) => void damaged.add(head(named(name)).id),
    /** Somebody else deletes the file, or brings it back. */
    remove: (name: string) => {
      const file = named(name);
      file.deletedBy = `GONE-${(count += 1)}`;
      announce(file, "delete");
    },
    putBack: (name: string) => {
      const file = named(name);
      file.deletedBy = undefined;
      announce(file, "delete");
      if (file.row) owe(file.row);
      tellHost(file);
    },
    /** Somebody may only read from now on, though their page was opened to write. */
    makeReader: (by: string) => void readers.add(by),
    /**
     * The file has another document: bytes were written over it, and then text
     * again, or a backup that knew of none is put back. Nobody is told.
     */
    makeAgain: (name: string, text = head(named(name)).text) => {
      const file = named(name);
      file.versions.push({ id: nextId(file), text: "", by: "backup", origin: "program", mime: "image/png" }, { id: nextId(file), text, by: "backup", origin: "program" });
      everHad.set(head(file).id, text);
      file.row = undefined;
    },
    /** A copy of what it has of the file, to be put back later. Nobody is told then. */
    backUp: (name: string) => {
      const { versions, row } = named(name);
      const kept = { versions: [...versions], row: row && { ...row, waiting: [...row.waiting] } };
      const had = { beside: new Map(beside), refused: refused.length };
      return () => {
        Object.assign(named(name), { versions: [...kept.versions], row: kept.row && { ...kept.row, waiting: [...kept.row.waiting] } });
        for (const one of [...beside.keys()]) if (!had.beside.has(one)) beside.delete(one);
        refused.length = had.refused;
      };
    },
    /** A backup is put back from before the file was made, and nobody is told. */
    lose: (name: string) => void files.delete(named(name).id),
    /** A program writes bytes over it. */
    storeBytes: (name: string, mime: string) => {
      const file = named(name);
      file.row = undefined;
      append(file, { id: nextId(file), text: "", by: "classmate", origin: "program", mime });
    },
    names: () => [...files.values()].map((one) => one.name),
    /** How many writes from outside its document has yet to be given. */
    writesWaiting: (name: string) => named(name).row?.waiting.filter(({ kind }) => kind === "write").length ?? 0,
    /** A program writes the file. */
    store: (name: string, text: string): void => writeText(named(name), nextId(named(name)), text, "classmate", "program"),
  };
};
