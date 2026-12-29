/**
 * What `override.ts`'s tests call: a program that writes a file somebody has
 * open. The file is its room's text; what is around that in a tab is a
 * stand-in. Imported by `override.ts` as a type only.
 */
import * as Y from "yjs";

import { openFilesOverride } from "./override";

/** A file open in a tab that says `source`, and what a program sees of it. */
export const openInATab = (source: string, readonly = false, replacement?: { mime: string }) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, source);
  let stores = 0;
  const sharedText = {
    room: { text, replacement },
    get source() {
      return text.toString();
    },
    store: async () => void (stores += 1),
  };
  const override = openFilesOverride({
    mapping: { of: () => "FILE" } as never,
    openFiles: new Map([["FILE", { sharedText, readonly }]]) as never,
  });
  return { override, text, countStores: () => stores };
};

/** A program writes `values` into the file, one after another: what it reads back after each, and how many versions are stored. */
export const writeFromAProgram = (source: string, values: string[]) => {
  const { override, countStores } = openInATab(source);
  const readBack = values.map((value) => {
    if (!override.put("data.csv", value)) throw new Error("not taken");
    return override.get("data.csv");
  });
  return { readBack, stores: countStores() };
};

/** The same in the tab of somebody who may only read it: whether the write is taken here, and what the file says after. */
export const writeFromAReadersProgram = (source: string, value: string) => {
  const { override, text, countStores } = openInATab(source, true);
  const isTaken = override.put("data.csv", value);
  return { isTaken, says: text.toString(), stores: countStores() };
};

/** A program reads and writes a file that an image was written over while it was open: what is read and taken here, and what the tab says. */
export const writeOverAnOpenFileOfBytes = () => {
  const { override, text } = openInATab("x,y\n", false, { mime: "image/png" });
  return { read: override.get("data.csv"), isTaken: override.put("data.csv", "1,2\n"), says: text.toString() };
};
