/**
 * What `places.ts`'s tests call: a shared text, and people whose carets are
 * kept as places in it between keystrokes, as the editor's binding keeps
 * them. Imported by `places.ts` as a type only.
 */
import * as Y from "yjs";

import { placesOf, type Places } from "./places";

const textSaying = (initial: string) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, initial);
  return text;
};

const offsetOf = (text: Y.Text, place: Y.RelativePosition) => Y.createAbsolutePositionFromRelativePosition(place, text.doc!)!.index;

/** Two people with their carets at one offset type "one" and "two", a letter each in turn. */
export const typeInTurn = (initial: string, at: number) => {
  const text = textSaying(initial);
  const carets = [at, at];
  const words = ["one", "two"];
  for (let letter = 0; letter < 3; letter++) {
    for (const who of [0, 1]) {
      const other = 1 - who;
      const kept: Places = placesOf(text, carets[other], carets[other]);
      text.insert(carets[who], words[who][letter]);
      carets[who] += 1;
      carets[other] = offsetOf(text, kept.end);
    }
  }
  return text.toString();
};

/** "word" is selected in "a word here", and somebody else types "X" at an offset, over as many characters as they say. */
export const afterTheyType = (at: number, over = 0) => {
  const text = textSaying("a word here");
  const kept = placesOf(text, 2, 6);
  text.doc!.transact(() => {
    text.delete(at, over);
    text.insert(at, "X");
  });
  const [start, end] = [offsetOf(text, kept.start), offsetOf(text, kept.end)];
  const now = text.toString();
  return `${now.slice(0, start)}[${now.slice(start, end)}]${now.slice(end)}`;
};
