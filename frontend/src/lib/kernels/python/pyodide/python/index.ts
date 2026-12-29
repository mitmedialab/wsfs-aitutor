/// <reference types="vite/client" />

import patchMatplotlib from "./patch_matplotlib.py?raw";
import unloadLocalModules from "./unload_local_modules.py?raw";
import findImports from "./find_imports.py?raw";
import needsMatplotlib from "./needs_matplotlib.py?raw";
import closeFiles from "./close_files.py?raw";
import addToSysPath from "./add_to_sys_path.py?raw";

export const code = {
  patchMatplotlib,
  /** Whether running `source`, or anything else under `root`, could want matplotlib. */
  needsMatplotlib: (source: string, root: string) => `${needsMatplotlib}
needs_matplotlib(${JSON.stringify(source)}, ${JSON.stringify(root)})`,
  unloadLocalModules: (root: string) => `${unloadLocalModules}
unload_local_modules(local_roots=("${root}",))`,
  recursivelyFindExternalImports: (
    source: string,
    path: string,
    anywhere: readonly string[] = [],
  ) => `${findImports}
find_external_imports_of_local_modules(source=${JSON.stringify(source)}, path="${path}", recursive=True, anywhere=tuple(${JSON.stringify(anywhere)}))`,
  micropipInstall: (packageName: string) => `import micropip
await micropip.install("${packageName}")`,
  closeFiles: (descriptors: number[]) => `${closeFiles}
close_files(${JSON.stringify(descriptors)})`,
  addToSysPath: (path: string) => `${addToSysPath}
add_to_sys_path("${path}")`,
};
