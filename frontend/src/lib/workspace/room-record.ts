/**
 * A room's document's every update, written down in the page for browser
 * checks to read back. Development only: `Room` turns it on when a check has
 * set `window.__record` (`RECORD=1` in `e2e/browser/agent.mjs`).
 */
import type * as Y from "yjs";

/**
 * For browser checks hunting a merge bug, development only: every update to
 * a room's document, in order, with whether it was made here and by what --
 * enough to replay each tab's history offline and find the transaction that
 * did the damage. On only when a check sets `window.__record` before the page loads.
 */
export const record = (entry: string, doc: Y.Doc) => {
  const all = ((window as unknown as { __updates?: Record<string, unknown[]> }).__updates ??= {});
  const log: unknown[] = (all[entry] ??= []);
  const nameOf = (origin: unknown) =>
    origin === null || origin === undefined
      ? String(origin)
      : typeof origin !== "object"
        ? String(origin)
        : origin.constructor && origin.constructor !== Object
          ? origin.constructor.name
          : Object.keys(origin).join(",");
  doc.on("update", (update: Uint8Array, origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    let binary = "";
    for (const byte of update) binary += String.fromCharCode(byte);
    log.push({ t: Date.now(), client: doc.clientID, local: transaction.local, by: nameOf(origin), update: btoa(binary) });
  });
};
