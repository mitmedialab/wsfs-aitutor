/**
 * What `tree-paths.ts`'s tests call: a tree that holds exactly the paths it
 * is given, spelled the tree's way (a folder with a trailing `/`). Imported
 * by `tree-paths.ts` as a type only.
 */
import { setHeaders } from "./headers";
import { createPlacer, renames } from "./tree-paths";

/** Where each of `uploads` lands inside `into`, in a tree holding `paths`. */
export const placeAmong = (paths: string[], into: string, uploads: string[]) => {
  const place = createPlacer((path) => paths.includes(path), into);
  return uploads.map(place);
};

/** Whether moving `from` to `to` is put back, where `main.py` and `week1/hello.py` have text above them. */
export const checkGuard = (from: string, to: string) => {
  setHeaders([
    { path: "main.py", metadata_text: "# Count to ten" },
    { path: "week1/hello.py", metadata_text: "# Say hello" },
    { path: "notes.md", metadata_text: null },
  ]);
  return renames(from, to);
};
