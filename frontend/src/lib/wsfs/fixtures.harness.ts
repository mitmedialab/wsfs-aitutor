/**
 * Entries, requests and queued items, as the wsfs tests need them -- shared
 * by several modules' harnesses. Test code only: nothing outside a
 * `*.harness.ts` imports it.
 */
import type { Metadata, SubmittedRequest } from "./contract";
import type { Entry } from "./outbox";

/** A confirmed entry, every token `V-1` unless a test says otherwise. */
export const entry = (
  id: string,
  name: string,
  more: Partial<Metadata> = {},
): Metadata =>
  ({
    id,
    name,
    type: "file",
    parent: null,
    name_version: "V-1",
    parent_version: "V-1",
    deleted_version: "V-1",
    content_version: "V-1",
    ...more,
  }) as Metadata;

export const folder = (id: string, name: string, more: Partial<Metadata> = {}) =>
  entry(id, name, { type: "folder", content_version: null, ...more });

/** A queued item holding `request` as it was asked for. */
export const enqueue = (request: Partial<SubmittedRequest> & { op: string; transaction: string }): Entry =>
  ({ session: "S", at: "2026-01-01T00:00:00.000Z", request }) as unknown as Entry;

export const rename = (id: string, name: string, transaction: string) =>
  enqueue({ op: "rename", id, name, transaction, name_version: "V-1" } as never);

export const move = (id: string, name: string, parent: string | null, transaction: string) =>
  enqueue({ op: "move", id, name, parent, transaction } as never);

export const remove = (id: string, transaction: string) =>
  enqueue({ op: "delete", id, transaction } as never);

export const write = (id: string, transaction: string, text = "typed") =>
  enqueue({
    op: "write",
    id,
    transaction,
    content_version: "V-1",
    content: { type: "text", content: text },
    draft: false,
  } as never);

export const create = (
  id: string,
  name: string,
  transaction: string,
  content: string | null = "",
) =>
  enqueue({
    op: "create",
    id,
    name,
    type: "file",
    parent: null,
    transaction,
    ...(content === null ? {} : { content: { type: "text", content } }),
  } as never);
