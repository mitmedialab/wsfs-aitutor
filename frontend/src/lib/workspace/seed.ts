/**
 * How a file's document begins: with the text of the version it is named after.
 *
 * EVERYBODY WHO BEGINS ONE MAKES THE SAME CHARACTERS, under the same names: a
 * browser that has nobody to ask, and Hocuspocus (`hocuspocus/src/seed.ts`). So it
 * doesn't matter who was first, or that there were two: merged, the text is
 * there once. That is why the client id is worked out from the document's name.
 * It is nobody else's within that document, which is all that Yjs asks.
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import { CONTENT } from "./room-text";

const clientOf = (name: string) => parseInt(name.replaceAll("-", "").slice(-8), 16);

/** Whether nobody has changed the document `name` since it began, as far as this copy of it goes. */
export const isAsItBegan = (name: string, doc: Y.Doc): boolean =>
  [...doc.store.clients.keys()].every((client) => client === clientOf(name)) && Y.snapshot(doc).ds.clients.size === 0;

/** The document `name` as it begins, as a Yjs update. `text`: what the file said at the version `name`. */
export const seedOf = (name: string, text: string): Uint8Array => {
  const doc = new Y.Doc();
  doc.clientID = clientOf(name);
  if (text !== "") doc.getText(CONTENT).insert(0, lineFeeds(text));
  return Y.encodeStateAsUpdate(doc);
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests (see `vite.config.ts`) and erased
// with every other type from a build. See `seed.harness.ts`.
import type { Table } from "../../../suede.nests/dsl.import.meta.vitest.ts";
import type { encodeSeed } from "./seed.harness";

declare namespace seedOf {
  /** The very bytes that Hocuspocus makes: `hocuspocus/test/seed.test.ts` holds it to the same ones. */
  export type SameAsHocuspocus = Table<
    typeof encodeSeed,
    [
      [
        args: ["22222222-2222-4222-8222-22222222abcd", "h\u00e9llo\r\nw\u00f6rld \ud83c\udf89\rend"],
        expected: "AQHN14qRAgAEAQdjb250ZW50FmjDqWxsbwp3w7ZybGQg8J+OiQplbmQA",
      ],
      [args: ["22222222-2222-4222-8222-22222222abcd", ""], expected: "AAA="],
    ]
  >;
}
