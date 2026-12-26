/**
 * What `room-text.ts`'s tests call. Imported by it as a type only.
 */
import * as Y from "yjs";
import { become } from "./room-text";

/** What a room says that is made to say `next`, all that was put into it on the way, and how much was taken out. */
export const makeItSay = (before: string, next: string) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, before);
  const [put, took]: [string[], number[]] = [[], []];
  text.observe(({ delta }) => {
    for (const one of delta) {
      if (typeof one.insert === "string") put.push(one.insert);
      if (one.delete !== undefined) took.push(one.delete);
    }
  });
  const isChanged = become(text, next);
  return { isChanged, says: text.toString(), put: put.join(""), took: took.reduce((sum, one) => sum + one, 0) };
};
