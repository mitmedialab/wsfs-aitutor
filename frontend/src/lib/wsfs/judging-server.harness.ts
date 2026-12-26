/**
 * A server for the tests that JUDGES as the real one does (`backend/wsfs/service.py`):
 * a transaction it has is answered again and applied once, a write is refused
 * unless it follows the version the file is at, a save goes into the file's
 * document, and each one applied comes back on the stream with what it changed
 * there. `workspace.harness.ts` has the simpler one, which accepts
 * everything, and so can't tell a write made from the wrong version.
 */
import * as Y from "yjs";
import { lineFeeds } from "../line-ends";
import { digestOf, fromBase64, toBase64 } from "./bytes";
import { ID_TAKEN, INCOMPLETE, OTHER_DOCUMENT, type Metadata, type Response, type Save, type StreamEvent, type SubmittedRequest, type Write } from "./contract";
import { deltaBetween, editsFor } from "./delta";
import type { StreamListener, Transport } from "./transport";

type Version = { id: string; text: string; by: string; mime?: string };
type File = { id: string; name: string; versions: Version[]; doc: Y.Doc; document: string };
type Listening = { listener: StreamListener; isHeld: boolean };

export const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

const AT = { minted_at: null, offset: null, accepted_at: "2026-01-01T00:00:00Z" };

const textOf = (doc: Y.Doc) => doc.getText("content");
const documentOf = (text: string) => {
  const doc = new Y.Doc();
  textOf(doc).insert(0, lineFeeds(text));
  return doc;
};
/** Make the document say `text`, by the lines in which it says something else. */
const say = (doc: Y.Doc, text: string) =>
  doc.transact(() => {
    for (const edit of editsFor(deltaBetween(textOf(doc).toString(), lineFeeds(text))))
      if ("insert" in edit) textOf(doc).insert(edit.at, edit.insert);
      else textOf(doc).delete(edit.at, edit.remove);
  });

/** What is no letter is deleted from it, as `read_update` (`backend/wsfs/updates.py`) takes it. */
const keepOnlyText = (doc: Y.Doc) =>
  doc.transact((transaction) => {
    for (const structs of [...doc.store.clients.values()])
      for (const one of [...structs]) if (one instanceof Y.Item && !(one.content instanceof Y.ContentString)) one.delete(transaction);
  });

/** A workspace with these files. Each one's id is its name after `E-`. */
export const judgingServer = (starters: Record<string, string>) => {
  const files = new Map<string, File>();
  for (const [name, text] of Object.entries(starters))
    files.set(`E-${name}`, { id: `E-${name}`, name, versions: [{ id: `V-1-${name}`, text, by: "starter" }], doc: documentOf(text), document: text ? `D-1-${name}` : `E-${name}` });
  /** The text of every write it was given and did not make a file's content. */
  const refused: (string | undefined)[] = [];
  const streams = new Set<Listening>();
  /** All that was announced. A token is how much of it the snapshot shows, and its stream begins there. */
  const announced: StreamEvent[] = [];
  let again = 0;

  const named = (name: string) => [...files.values()].find((one) => one.name === name)!;
  const head = (file: File) => file.versions.at(-1)!;
  const metadata = (file: File) =>
    ({
      id: file.id, type: "file", name: file.name, parent: null, deleted: false,
      name_version: "N", parent_version: "P", deleted_version: file.versions[0].id, content_version: head(file).id, modified_at: AT,
    }) as Metadata;
  /** How long an update may be, in base64, and still be sent to everybody. */
  const limits = { mostUpdate: Infinity };
  const announce = (file: File, type: "write" | "create", change?: Uint8Array) => {
    const { id } = head(file);
    const update = change && toBase64(change);
    const event = {
      type, transaction: id, id: file.id, value: type === "create" ? metadata(file) : id, at: AT,
      ...(update !== undefined && update.length <= limits.mostUpdate ? { update, document: file.document } : {}),
    };
    announced.push(event as StreamEvent);
    for (const one of streams) if (!one.isHeld) one.listener.event(event as StreamEvent);
  };

  /** The file's next version is what its document says once `change` has been made in it. */
  const append = (file: File, transaction: string, by: string, change: () => void) => {
    const before = Y.encodeStateVector(file.doc);
    change();
    file.versions.push({ id: transaction, text: textOf(file.doc).toString(), by });
    announce(file, "write", Y.encodeStateAsUpdate(file.doc, before));
  };

  /** The answer, but for a save's digest. */
  const judge = (request: SubmittedRequest, by: string): Response => {
    const { op, transaction, id, content, content_version, draft } = request as Write & { name?: string };
    const text = content?.type === "text" ? content.content : undefined;
    const file = files.get(id);
    const refuse = (reason: string, version?: string) => (refused.push(text), { rejected: true, reason, version }) as Response;
    if (file?.versions.some((one) => one.id === transaction)) return { rejected: false };
    if ((op as string) === "create") {
      if (file !== undefined) return { rejected: true, reason: ID_TAKEN };
      const made = { id, name: (request as { name?: string }).name!, versions: [{ id: transaction, text: text ?? "", by }], doc: documentOf(text ?? ""), document: text ? `D-${(again += 1)}-${id}` : id };
      files.set(id, made);
      announce(made, "create");
      return { rejected: false };
    }
    if ((op as string) === "save") {
      if (file === undefined) return refuse("no such entry");
      if ((request as unknown as Save).document !== file.document) return { rejected: true, reason: OTHER_DOCUMENT };
      const next = new Y.Doc();
      Y.applyUpdate(next, Y.encodeStateAsUpdate(file.doc));
      Y.applyUpdate(next, fromBase64((request as unknown as Save).update));
      if (next.store.pendingStructs !== null || next.store.pendingDs !== null)
        return { rejected: true, reason: INCOMPLETE };
      keepOnlyText(next);
      append(file, transaction, by, () => (file.doc = next));
      return { rejected: false };
    }
    if (op !== "write") throw new Error(`not judged here: ${op}`);
    if (draft) return (refused.push(text), { rejected: false, draft: true });
    if (file === undefined) return refuse("no such entry");
    if (content_version !== head(file).id) return refuse("content was already updated", head(file).id);
    append(file, transaction, by, () => say(file.doc, text ?? ""));
    return { rejected: false };
  };
  const answerTo = async (request: SubmittedRequest, by: string): Promise<Response> => {
    const answer = judge(request, by);
    if (answer.rejected || request.op !== "save") return answer;
    const made = files.get(request.id)!.versions.find((one) => one.id === request.transaction)!;
    return { ...answer, digest: await digestOf(made.text) };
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
          rejected_transactions: answers.filter(({ rejected }) => rejected),
        };
      },
      submit: async (_: string, request: SubmittedRequest) => {
        await tick(1);
        if (!way.takesSaves) throw new Error("turned away");
        return answerTo(request, by);
      },
      content: async (_: string, id: string, version: string) => {
        await tick(1);
        const found = files.get(id)?.versions.find((one) => one.id === version);
        if (!found) throw new Error("404");
        if (found.mime) return { kind: "binary", mime: found.mime, bytes: new Uint8Array() };
        return { kind: "text", text: found.text };
      },
      openDocument: async (_: string, id: string, state: string) => {
        await tick(1);
        if (!way.answersInitialize) throw new Error("offline");
        const file = files.get(id);
        if (!file || head(file).mime) throw new Error("404");
        return {
          version: head(file).id,
          document: file.document,
          state: toBase64(Y.encodeStateVector(file.doc)),
          update: toBase64(Y.encodeStateAsUpdate(file.doc, fromBase64(state))),
        };
      },
      follow: (_: string, token: string, listener: StreamListener) => {
        const one = { listener, isHeld };
        streams.add(one);
        mine.add(one);
        listener.alive();
        if (!isHeld) for (const event of announced.slice(Number(token))) listener.event(event);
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
    limits,
    refused,
    text: (name: string) => head(named(name)).text,
    versions: (name: string) => named(name).versions.map((one) => one.text),
    versionIds: (name: string) => named(name).versions.map((one) => one.id),
    /** Who made the version it is at. */
    savedBy: (name: string) => head(named(name)).by,
    /** The file's document. */
    document: (name: string) => named(name).doc,
    /** ...and its name. */
    documentName: (name: string) => named(name).document,
    /** Another is made of the file's text, or of `text` where a backup is put back that knew of none, and nobody is told. */
    makeAgain: (name: string, text = head(named(name)).text) => {
      const file = named(name);
      if (text !== head(file).text) file.versions.push({ id: `V-${file.versions.length + 1}-${name}`, text, by: "backup" });
      file.doc = documentOf(text);
      file.document = `D-again-${(again += 1)}-${name}`;
    },
    /** A backup is put back: the file and its document are as they were at `state`, and nobody is told. */
    putBack: (name: string, state: Uint8Array) => {
      const file = named(name);
      file.doc = new Y.Doc();
      Y.applyUpdate(file.doc, state);
      file.versions.push({ id: `V-${file.versions.length + 1}-${name}`, text: textOf(file.doc).toString(), by: "backup" });
    },
    /** A backup is put back from before the file was made, and nobody is told. */
    lose: (name: string) => void files.delete(named(name).id),
    /** A program writes bytes over it. */
    storeBytes: (name: string, mime: string) => {
      const file = named(name);
      file.versions.push({ id: `V-${file.versions.length + 1}-${name}`, text: "", by: "classmate", mime });
      announce(file, "write");
    },
    names: () => [...files.values()].map((one) => one.name),
    /** Somebody else saves. */
    store: (name: string, text: string) => {
      const file = named(name);
      append(file, `V-${file.versions.length + 1}-${name}`, "classmate", () => say(file.doc, text));
    },
  };
};
