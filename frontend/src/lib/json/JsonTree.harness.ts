/** What `JsonTree.svelte`'s tests use. */
import * as Y from "yjs";

/** A shared text of nobody else's, saying `source`. */
export const sharedText = (source: string) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, source);
  return text;
};

/** Two frames: the tree is read again once in each. */
export const drawn = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
