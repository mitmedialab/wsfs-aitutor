/**
 * What `room-text.ts`'s tests call: a room's text, made in a document of its
 * own, with typing carried into it. Imported by `room-text.ts` as a type
 * only.
 */
import * as Y from "yjs";
import { carryIn } from "./room-text";

/**
 * What a room that says `theirs` says once typing done in an editor that
 * opened on `base`, before it was bound, is carried into it.
 */
export const carryIntoRoom = (base: string, ours: string, theirs: string) => {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, theirs);
  carryIn(text, base, ours);
  return text.toString();
};
