/**
 * How a file's document begins: with the text of the version it is named after.
 *
 * EVERYBODY WHO BEGINS ONE MAKES THE SAME CHARACTERS, under the same names: a
 * browser that has nobody to ask, and Hocuspocus (`hocuspocus/seed.ts`). So it
 * doesn't matter who was first, or that there were two: merged, the text is
 * there once. That is why the client id is worked out from the document's name.
 * It is nobody else's within that document, which is all that Yjs asks.
 */
import * as Y from "yjs";

import { lineFeeds } from "../line-ends";
import { CONTENT } from "./room-text";

/** The document `name` as it begins, as a Yjs update. `text`: what the file said at the version `name`. */
export const seedOf = (name: string, text: string): Uint8Array => {
  const doc = new Y.Doc();
  doc.clientID = parseInt(name.replaceAll("-", "").slice(-8), 16);
  if (text !== "") doc.getText(CONTENT).insert(0, lineFeeds(text));
  return Y.encodeStateAsUpdate(doc);
};
