/**
 * What `views.ts`'s tests call: the view a name opens in, and whether its text
 * gets the JSON tree. Imported by `views.ts` as a type only.
 */
import { dialectOf } from "../json/parse";
import { chooseView } from "./views";

export const viewOf = (path: string) => ({
  view: chooseView(path) ?? "text",
  tree: dialectOf(path) ?? null,
});
