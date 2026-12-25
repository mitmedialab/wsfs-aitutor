/**
 * The workspace file system's protocol, by hand: the few calls a script needs
 * to read and change one file. The app's own client is `frontend/src/lib/wsfs`
 * (an outbox, a sync loop, a cache, retries); this is the same wire contract
 * (`backend/wsfs/contract.py`) with none of that, to show its shape.
 *
 *   initialize  POST /wsfs/workspaces/{w}/initialize   the whole tree, with the
 *               version tokens the next change to each entry must present
 *   content     GET  /wsfs/workspaces/{w}/entries/{e}/content
 *   transact    POST /wsfs/workspaces/{w}/transactions  one change, judged
 *               against the version it names (compare-and-set)
 */

/** A UUIDv7: its first 48 bits are the moment it was minted, which the server reads as when the change happened (`backend/wsfs/minted.py`). */
export const mint = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let ms = BigInt(Date.now());
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70; // version 7
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** The workspace's entries, each with its version tokens. */
export const initialize = async (person, workspace) =>
  (await person.call("POST", `/wsfs/workspaces/${workspace}/initialize`, { outbox: [] })).entries;

/** The entry at the root called `name`, live. */
export const atRoot = (entries, name) => entries.find((e) => e.name === name && !e.parent && !e.deleted);

/** A text file's content now. */
export const read = async (person, workspace, entry) =>
  (await person.call("GET", `/wsfs/workspaces/${workspace}/entries/${entry.id}/content`)).content;

/**
 * Replace a root file's text, if it is still the version just read. The server
 * refuses (409, "content was already updated") a write whose `content_version` is not the
 * file's newest: somebody else wrote it in between.
 */
export const rewrite = async (person, workspace, name, change) => {
  const entry = atRoot(await initialize(person, workspace), name);
  if (!entry) throw new Error(`no ${name} at the root of ${workspace}`);
  const before = await read(person, workspace, entry);
  return person.call("POST", `/wsfs/workspaces/${workspace}/transactions`, {
    op: "write",
    transaction: mint(),
    id: entry.id,
    content_version: entry.content_version,
    content: { type: "text", content: change(before) },
  });
};
