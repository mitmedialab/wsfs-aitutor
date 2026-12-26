/**
 * A server for the tests that JUDGES as the real one does (`backend/wsfs/service.py`):
 * a transaction it has is answered again and applied once, a write is refused
 * unless it follows the version the file is at, and each one applied comes back
 * on the stream. `workspace.harness.ts` has the simpler one, which accepts
 * everything, and so can't tell a write made from the wrong version.
 */
import type { Metadata, Response, StreamEvent, SubmittedRequest, Write } from "./contract";
import type { StreamListener, Transport } from "./transport";

type Version = { id: string; text: string; by: string };
type File = { id: string; name: string; versions: Version[] };
type Listening = { listener: StreamListener; isHeld: boolean };

export const tick = (ms = 20) => new Promise((wake) => setTimeout(wake, ms));

const AT = { minted_at: null, offset: null, accepted_at: "2026-01-01T00:00:00Z" };

/** A workspace with these files. Each one's id is its name after `E-`. */
export const judgingServer = (starters: Record<string, string>) => {
  const files = new Map<string, File>();
  for (const [name, text] of Object.entries(starters))
    files.set(`E-${name}`, { id: `E-${name}`, name, versions: [{ id: `V-1-${name}`, text, by: "starter" }] });
  /** The text of every write it was given and did not make a file's content. */
  const refused: (string | undefined)[] = [];
  const streams = new Set<Listening>();

  const named = (name: string) => [...files.values()].find((one) => one.name === name)!;
  const head = (file: File) => file.versions.at(-1)!;
  const metadata = (file: File) =>
    ({
      id: file.id, type: "file", name: file.name, parent: null, deleted: false,
      name_version: "N", parent_version: "P", deleted_version: "D", content_version: head(file).id, modified_at: AT,
    }) as Metadata;
  const announce = (file: File, type: "write" | "create") => {
    const { id } = head(file);
    const event = { type, transaction: id, id: file.id, value: type === "create" ? metadata(file) : id, at: AT };
    for (const one of streams) if (!one.isHeld) one.listener.event(event as StreamEvent);
  };

  const judge = (request: SubmittedRequest, by: string): Response => {
    const { op, transaction, id, content, content_version, draft } = request as Write & { name?: string };
    const text = content?.type === "text" ? content.content : undefined;
    const file = files.get(id);
    const refuse = (reason: string, version?: string) => (refused.push(text), { rejected: true, reason, version }) as Response;
    if (file?.versions.some((one) => one.id === transaction)) return { rejected: false };
    if ((op as string) === "create") {
      const made = { id, name: (request as { name?: string }).name!, versions: [{ id: transaction, text: text ?? "", by }] };
      files.set(id, made);
      announce(made, "create");
      return { rejected: false };
    }
    if (op !== "write") throw new Error(`not judged here: ${op}`);
    if (draft) return (refused.push(text), { rejected: false, draft: true });
    if (file === undefined) return refuse("no such entry");
    if (content_version !== head(file).id) return refuse("content was already updated", head(file).id);
    file.versions.push({ id: transaction, text: text ?? "", by });
    announce(file, "write");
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
          token: "T",
          entries: [...files.values()].map(metadata),
          applied_transactions: answers.filter(({ rejected }) => !rejected).map(({ transaction }) => transaction),
          rejected_transactions: answers.filter(({ rejected }) => rejected),
        };
      },
      submit: async (_: string, request: SubmittedRequest) => {
        await tick(1);
        if (!way.takesSaves) throw new Error("turned away");
        return judge(request, by);
      },
      content: async (_: string, id: string, version: string) => {
        await tick(1);
        const found = files.get(id)?.versions.find((one) => one.id === version);
        if (!found) throw new Error("404");
        return { kind: "text", text: found.text };
      },
      follow: (_: string, __: string, listener: StreamListener) => {
        const one = { listener, isHeld };
        streams.add(one);
        mine.add(one);
        listener.alive();
        return { close: () => (streams.delete(one), mine.delete(one)) };
      },
      store: async () => undefined,
      clearDrafts: async () => undefined,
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
    text: (name: string) => head(named(name)).text,
    versions: (name: string) => named(name).versions.map((one) => one.text),
    versionIds: (name: string) => named(name).versions.map((one) => one.id),
    /** Who made the version it is at. */
    savedBy: (name: string) => head(named(name)).by,
    names: () => [...files.values()].map((one) => one.name),
    /** Somebody else saves. */
    store: (name: string, text: string) => {
      const file = named(name);
      file.versions.push({ id: `V-${file.versions.length + 1}-${name}`, text, by: "classmate" });
      announce(file, "write");
    },
  };
};
