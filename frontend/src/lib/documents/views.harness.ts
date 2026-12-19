/**
 * What `views.ts`'s tests call: the view a name opens in, and whether its text
 * gets the JSON tree. Imported by `views.ts` as a type only.
 */
import { dialectOf } from "../json/dialect";
import { allowEditors, chooseView, isAllowed } from "./views";

export const viewOf = (path: string) => ({
  view: chooseView(path) ?? "text",
  tree: dialectOf(path) ?? null,
});

/**
 * The same, in a deployment that offers only `names` (`null`: every editor),
 * as `FileView` decides it: the tree only where `json` is offered. The
 * offer is put back to every editor afterwards.
 */
export const viewAllowing = (names: string[] | null, path: string) => {
  allowEditors(names);
  try {
    return { view: chooseView(path) ?? "text", tree: (isAllowed("json") && dialectOf(path)) || null };
  } finally {
    allowEditors(undefined);
  }
};
