/**
 * What `views.ts`'s tests call: the view a name opens in, and what is drawn
 * beside its text. Imported by `views.ts` as a type only.
 */
import { allowEditors, besideFor, chooseView } from "./views";

export const viewOf = (path: string) => ({
  view: chooseView(path) ?? "text",
  beside: besideFor(path)?.name ?? null,
});

/**
 * The same, in a deployment that offers only `names` (`null`: every editor).
 * The offer is put back to every editor afterwards.
 */
export const viewAllowing = (names: string[] | null, path: string) => {
  allowEditors(names);
  try {
    return viewOf(path);
  } finally {
    allowEditors(undefined);
  }
};
