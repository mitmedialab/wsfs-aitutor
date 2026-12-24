/**
 * What the tests of a document's editor share: a file's text in a room of
 * its own, somebody else's edit of it, and what the editor's page shows.
 * Imported by components as a type only, so it never reaches a build.
 */
import * as Y from "yjs";
import { layout } from "../json/document";
import type { Json } from "../json/parse";

export { frames } from "$lib/harness";

/** A file's text, laid out as a new file is, in a room of its own. */
export const textOf = (value: unknown) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, `${layout(value as Json)}\n`);
  return text;
};

/** Somebody else puts `characters` in the text, straight before the first `before`. */
export const insertBefore = (text: Y.Text, before: string, characters: string) => {
  const at = text.toString().indexOf(before);
  if (at < 0) throw new Error(`no ${before} in the text`);
  text.doc!.transact(() => text.insert(at, characters), "somebody else");
};

export const region = (root: HTMLElement, name: string) => root.querySelector<HTMLElement>(`[data-region="${name}"]`);
