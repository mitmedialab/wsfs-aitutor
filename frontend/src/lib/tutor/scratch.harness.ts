/**
 * What `scratch.ts`'s tests call. Imported as a type only.
 */
import type { Contents } from "../kernels/python";
import { changesOf, filesForRun, linkFolders, scratch, tutorPaths, type RunFile } from "./scratch";

const RUN_FILE: RunFile = {
  path: "/tutor/check.py",
  workspace: { "main.py": "x = 1", "src/a.py": "" },
  folders: {
    "/course": { "README.md": "# Course" },
    "/tutor": { "check.py": "import main", "lib/util.py": "X = 1" },
  },
  writable: ["/tutor"],
};

/** Where a `run_file` call's files are laid out, and what two of them hold. */
export const laidOut = () => {
  const { files } = filesForRun(RUN_FILE);
  return {
    paths: [...files.keys()].sort(),
    main: files.get("main.py"),
    check: files.get(".folders/tutor/check.py"),
  };
};

/** The setup a run starts with, a line at a time. */
export const linked = () => linkFolders(["/course", "/tutor"]).split("\n");

/** What the kernel would see at `path`: what it lists there, and its stat. */
export const looked = (path: string) => {
  const fs = scratch(
    filesForRun({ ...RUN_FILE, folders: { "/tutor": { "é": "", "check.py": "é", "lib/util.py": "" } } }).files,
  );
  // `é` is two bytes: the check's size above.
  fs.delete(".folders/tutor/é");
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

/** A folder made with nothing in it, as `mkdir` makes one, then written into and deleted. */
export const mkdirThenListed = () => {
  const fs = scratch(new Map());
  fs.put(".folders/memory", null);
  const top = fs.listDirectory("")?.sort();
  const inside = fs.listDirectory(".folders/memory")?.sort();
  fs.put(".folders/memory/progress.md", "x");
  const afterWrite = fs.listDirectory(".folders/memory")?.sort();
  fs.delete(".folders/memory");
  return { top, inside, afterWrite, afterDelete: fs.listDirectory(".folders/memory") };
};

/** A run's changes: some kept, most not. */
export const changed = () => {
  const { files, before } = filesForRun({
    ...RUN_FILE,
    workspace: { "main.py": "x = 1", "data.csv": "1,2" },
    folders: { "/course": { "README.md": "# Course" }, "/tutor": { "check.py": "print(1)", "old.txt": "" } },
  });
  files.set(".folders/tutor/out.csv", "n\n1\n");
  files.set(".folders/tutor/check.py", "print(2)");
  files.set(".folders/tutor/plot.png", new Uint8Array([137, 80]));
  files.delete(".folders/tutor/old.txt");
  files.set(".folders/course/README.md", "# Defaced");
  files.set("main.py", "x = 2");
  files.delete("data.csv");
  // The kernel's own, made by putting folders on sys.path and importing.
  files.set(".folders/tutor/__init__.py", "");
  files.set("__init__.py", "");
  files.set("__pycache__/main.cpython-312.pyc", new Uint8Array([1]));
  return changesOf(before, files, ["/tutor", "/memory"]);
};

/** A traceback as the kernel prints it, said as the tutor knows the files. */
export const spoken = () =>
  tutorPaths(
    'File "/home/pyodide/.folders/tutor/check.py", line 2, in <module>; File "/home/pyodide/main.py", line 1',
  );
