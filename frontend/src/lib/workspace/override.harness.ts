/**
 * What `override.ts`'s tests call: a program that writes a file somebody has
 * open. The file is its room's text; what is around that in a tab is a
 * stand-in. Imported by `override.ts` as a type only.
 */
import * as Y from "yjs";

import { openFilesOverride } from "./override";
import { become } from "./room-text";

/** A file open in a tab that says `source`, and what a program sees of it. */
export const openInATab = (source: string) => {
  const text = new Y.Doc().getText("content");
  text.insert(0, source);
  let stores = 0;
  const sharedText = {
    room: { ready: true },
    get source() {
      return text.toString();
    },
    forceReplace: (value: string) => become(text, value),
    store: async () => void (stores += 1),
  };
  const override = openFilesOverride({
    workspace: { write: () => { throw new Error("written around the room") } } as never,
    mapping: { of: () => "FILE" } as never,
    openFiles: new Map([["FILE", { sharedText }]]) as never,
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
