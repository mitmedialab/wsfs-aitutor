/**
 * A new document, made from the text of the version it is named after.
 *
 * EVERYBODY MAKES THE SAME ONE. Yjs names a character by who typed it and how
 * many they had typed. Made here and made in a browser that is offline
 * (`frontend/src/lib/workspace/seed.ts`), the characters have the same names, so
 * the two merge into one text and not into two, one after the other.
 * `test/seed.test.ts` and the frontend's test hold the same bytes.
 */
import * as Y from "yjs";

/** The name a file's text has in its document. */
export const CONTENT = "content";

/** What a document says that nobody has typed in: `text`, with line feeds, as an editor has it. */
export const buildSeed = (name: string, text: string): Uint8Array => {
  const doc = new Y.Doc();
  doc.clientID = Number.parseInt(name.slice(-8), 16);
  const said = text.replace(/\r\n?/g, "\n");
  if (said !== "") doc.getText(CONTENT).insert(0, said);
  return Y.encodeStateAsUpdate(doc);
};
