/**
 * What `tree-paths.ts`'s tests call: a tree that holds exactly the paths it
 * is given, spelled the tree's way (a folder with a trailing `/`). Imported
 * by `tree-paths.ts` as a type only.
 */
import { placing } from "./tree-paths";

/** Where each of `uploads` lands inside `into`, in a tree holding `paths`. */
export const placedAmong = (paths: string[], into: string, uploads: string[]) => {
  const place = placing((path) => paths.includes(path), into);
  return uploads.map(place);
};
