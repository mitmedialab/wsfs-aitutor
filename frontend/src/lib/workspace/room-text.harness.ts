/**
 * What `room-text.ts`'s tests call: a room's text, made in a document of its
 * own, with typing carried into it. Imported by `room-text.ts` as a type
 * only.
 */
import * as Y from "yjs";
import { carryIn } from "./room-text";

/**
 * What a room that says `holds` says once typing done in an editor that
 * opened on `opened`, before it was bound, is carried into it.
 */
export const carriedIn = (opened: string, typed: string, holds: string) => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, holds);
  carryIn(text, opened, typed);
  return text.toString();
};
