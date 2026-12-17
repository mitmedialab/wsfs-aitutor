/**
 * What `naming.ts`'s tests call: a tree that holds exactly the paths it is
 * given, spelled the tree's way (a folder with a trailing `/`). Imported by
 * `naming.ts` as a type only.
 */
import { draftPath, vacant } from "./naming";

/** Where a new `kind` lands inside `within`, in a tree holding `paths`. */
export const draftIn = (paths: string[], within: string, kind: "file" | "folder") =>
  draftPath((path) => paths.includes(path), within, kind);

/** The first free spelling of `path`, in a tree holding `paths`. */
export const vacantAmong = (paths: string[], path: string) =>
  vacant((candidate) => paths.includes(candidate), path);
