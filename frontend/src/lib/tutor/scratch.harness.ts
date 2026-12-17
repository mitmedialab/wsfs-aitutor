/**
 * What `scratch.ts`'s tests call. Imported as a type only.
 */
import type { Contents } from "../kernels/python";
import { filesForRun, scratch, type RunFile } from "./scratch";

/** The paths a `run_file` call's files are laid out at. */
export const laidOut = (run: RunFile) => [...filesForRun(run).keys()].sort();

const LAID: RunFile = {
  path: "check.py",
  files: { "check.py": "é=1", "lib/util.py": "X = 1" },
  workspace: { "main.py": "", "src/a.py": "" },
};

/** What the kernel would see at `path`: what it lists there, and its stat. */
export const looked = (path: string) => {
  const fs = scratch(filesForRun(LAID));
  return { listed: fs.listDirectory(path)?.sort(), stat: fs.stat(path) };
};

/** Files put under a folder and beside it, then the folder deleted. */
export const putThenDeleted = () => {
  const files = new Map<string, Contents>();
  const fs = scratch(files);
  for (const path of ["out/a.txt", "out/b/c.txt", "outside.txt"]) fs.put(path, "x");
  const afterPut = [...files.keys()].sort();
  fs.delete("out");
  return { afterPut, afterDelete: [...files.keys()].sort() };
};
