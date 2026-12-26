/** What `line-ends.ts`'s tests call: shared texts whose lines end in more than one way. */
import * as Y from "yjs";

import { fromShown, lineFeeds, toShown, useLineFeeds } from "./line-ends";

export const useAtOnce = (source: string) => {
  const [one, other] = [new Y.Doc(), new Y.Doc()];
  one.getText().insert(0, source);
  Y.applyUpdate(other, Y.encodeStateAsUpdate(one));
  useLineFeeds(one.getText());
  const alone = one.getText().toString();
  useLineFeeds(other.getText());
  Y.applyUpdate(one, Y.encodeStateAsUpdate(other));
  const together = one.getText().toString();
  useLineFeeds(one.getText());
  return { alone, together, again: one.getText().toString() };
};

/** The places on the screen that are not found again from the text, and those with other letters after them there. */
export const findEveryPlace = (text: string) => {
  const shown = lineFeeds(text);
  const places = Array.from({ length: shown.length + 1 }, (_, at) => at);
  return {
    lost: places.filter((at) => toShown(text, fromShown(text, at)) !== at),
    besideOthers: places.filter((at) => lineFeeds(text.slice(fromShown(text, at))) !== shown.slice(at)),
  };
};
