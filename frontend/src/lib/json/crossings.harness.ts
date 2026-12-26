/** What `crossings.ts`'s tests call. Imported by `crossings.ts` as a type only. */
import * as Y from "yjs";

import { Crossings } from "./crossings";
import { exchange, minutesLater, openTogether } from "./people.harness";

const open = () => {
  return openTogether(2, "one two three", (text) => ({ crossings: new Crossings(text), hand: {} }));
};

/** Two people and the word "two": what each copy then says crossed, and whether several people changed the text. */
export const afterEdits = (how: "typed there having heard" | "typed there not having heard" | "typed in one place" | "taken back" | "each removed a word") => {
  const [a, b] = open();
  const undo = new Y.UndoManager(a.text, { trackedOrigins: new Set([a.hand]) });
  const removeTwo = () => a.doc.transact(() => a.text.delete(4, 4), a.hand);
  if (how === "typed in one place") {
    a.text.insert(4, "x");
    b.text.insert(4, "y");
  } else if (how === "each removed a word") {
    removeTwo();
    b.text.delete(0, 4);
  } else {
    removeTwo();
    if (how !== "typed there not having heard") exchange(a.doc, b.doc);
    if (how === "taken back") undo.undo();
    else b.text.insert(4, "x");
  }
  exchange(b.doc, a.doc);
  exchange(a.doc, b.doc);
  return { crossed: [a.crossings.any, b.crossings.any], areSeveral: a.crossings.areSeveral && b.crossings.areSeveral };
};

/** Whether a crossing still counts this many seconds later. */
export const rememberedAfter = (seconds: number) => {
  const [a, b] = open();
  a.text.insert(4, "x");
  b.text.insert(4, "y");
  exchange(b.doc, a.doc);
  return minutesLater(seconds / 60, () => a.crossings.any);
};
