import type { PyodideAPI } from "pyodide";
import { code } from "./python";
import supported from "./supported-packages";

const Key = {
  MatplotLibEmit: "__python_web_kernel_emit_matplotlib",
} as const;

export type ImagePayload = {
  base64: string;
  format: "png" | "gif";
  width: number;
  height: number;
  /**
   * Which display this image belongs to: one per matplotlib figure. A figure
   * that is drawn again (an animation, `plt.pause`, a second `plt.show()` after
   * it changed) sends the same id with `update` set.
   */
  display_id?: string;
  /** This replaces the image last sent with the same `display_id`. */
  update?: boolean;
  /** Sent from inside a loop (`plt.pause`) rather than by `show`/`close`/the end of the run. */
  live?: boolean;
};

export const isImage = (query: any): query is ImagePayload =>
  typeof query === "object" &&
  query !== null &&
  typeof query.base64 === "string" &&
  typeof query.width === "number" &&
  typeof query.height === "number";

export const asImage = (payload: any) => {
  const image = payload.toJs({ dict_converter: Object.fromEntries });
  if (!isImage(image)) return;
  payload.destroy();
  return image;
};

/**
 * Whether `source`, or any program under `root`, could want matplotlib. In a
 * namespace of its own, so the student's program finds nothing of it.
 */
export const needsMatplotlib = (pyodide: PyodideAPI, source: string, root: string): boolean => {
  const namespace = pyodide.globals.get("dict")();
  try {
    return pyodide.runPython(code.needsMatplotlib(source, root), { globals: namespace });
  } finally {
    namespace.destroy();
  }
};

export const patchMatplotlib = async (
  pyodide: PyodideAPI,
  onImage: (payload: ImagePayload) => void,
) => {
  pyodide.globals.set(Key.MatplotLibEmit, (payload: unknown) => {
    const image = asImage(payload);
    if (image) onImage(image);
  });
  // Its messages are not the program's: left to print, they would be the
  // first lines of the run that needed it.
  await pyodide.loadPackage("matplotlib", { messageCallback: loadMsgFilter() });
  /**
   * IN A NAMESPACE OF ITS OWN, not in `pyodide.globals`, which is where the
   * student's program runs. A Python function looks its globals up in the
   * namespace it was defined in, so patch code defined among the student's
   * names would call the student's `time`, `max` or `id` the moment a program
   * assigned one -- and go on doing so in every later run of a pooled kernel.
   * The patch reaches the student's namespace itself (through `__main__`) for
   * the two things it needs there: the emit function set above, and the names
   * (`plt` and friends) that programs have always found already defined.
   */
  const namespace = pyodide.globals.get("dict")();
  try {
    await pyodide.runPythonAsync(code.patchMatplotlib, { globals: namespace });
  } finally {
    namespace.destroy();
  }
};

/**
 * The matplotlib patch's per-run hooks; see `patch_matplotlib.py`. Looked up in
 * `sys.modules` rather than in the globals, which the student's program shares
 * and may overwrite, and skipped when matplotlib never loaded.
 */
const matplotlibHook = (call: string) =>
  `(lambda m: m and m.${call})(__import__("sys").modules.get("__python_web_kernel_matplotlib__"))`;

/** Before a run: no figures left from the last one, interactive mode off. */
export const beginMatplotlibRun = (pyodide: PyodideAPI, liveUpdates: boolean) =>
  pyodide.runPython(
    matplotlibHook(`begin_run(${liveUpdates ? "True" : "False"})`),
  );

/**
 * After a run: draw what changed since it was last drawn (unless `draw` is
 * false), then close every figure.
 */
export const endMatplotlibRun = (pyodide: PyodideAPI, draw: boolean) =>
  pyodide.runPython(matplotlibHook(`end_run(${draw ? "True" : "False"})`));

/** Close the files with these descriptors, which the program left open. See `close_files.py`. */
export const closeFiles = (pyodide: PyodideAPI, descriptors: number[]) => {
  const namespace = pyodide.globals.get("dict")();
  try {
    pyodide.runPython(code.closeFiles(descriptors), { globals: namespace });
  } finally {
    namespace.destroy();
  }
};

export const unloadLocalModules = async (pyodide: PyodideAPI, root: string) => {
  const unloadedModules = await pyodide.runPythonAsync(code.unloadLocalModules(root));
  const report: string = unloadedModules.__str__();
  if (unloadedModules instanceof pyodide.ffi.PyProxy) unloadedModules.destroy();
  return report;
};

export const loadMsgFilter = (
  callback?: (msg: string) => void,
): ((message: string) => void) => {
  // We prevent some spam, otherwise every time you run a cell with an import it will show
  // "Loading bla", "Bla was already loaded from default channel", "Loaded bla"
  let wasAlreadyLoaded: boolean | undefined = undefined;
  const msgBuffer: string[] = [];

  return (msg) => {
    callback?.(msg);
    if (wasAlreadyLoaded === true) return;

    if (wasAlreadyLoaded === false) {
      if (msg.match(/already loaded from default channel$/)) return; // This is not the main package being loaded but another dependency that is already loaded - no need to list it.
      console.debug(msg);
    }

    if (wasAlreadyLoaded === undefined) {
      if (msg.match(/already loaded from default channel$/)) {
        wasAlreadyLoaded = true;
        return;
      }
      if (msg.match(/^Loading [a-z\-, ]*/)) {
        wasAlreadyLoaded = false;
        msgBuffer.forEach((m) => console.debug(m));
        console.debug(msg);
      }
    }
  };
};

export const loadMsgFilterAndCollectPackages = () => {
  const loadedPackages = new Set<string>();
  const loadedPrefix = "Loaded ";

  const messageCallback = loadMsgFilter((msg) =>
    msg
      .slice(loadedPrefix.length)
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean)
      .forEach((p) => loadedPackages.add(p)),
  );

  return { messageCallback, loadedPackages };
};

export const tryResolveProblematicDependencies = async (
  pyodide: PyodideAPI,
  loadedPackages: Set<string>,
) => {
  if (loadedPackages.has("networkx"))
    await pyodide.loadPackage("scipy", {
      messageCallback: loadMsgFilter(),
    });
};

/**
 * Import name -> what micropip installs. These are also looked for in EVERY
 * .py file in the workspace, not only the ones the run imports: a problem
 * set's tester may run the student's file with `runpy.run_path`, which no
 * import scan follows. See `find_imports.py`.
 */
const autoInstallableExternalPackages = new Map<string, string>([
  ["pycountry_convert", "pycountry_convert"],
  ["pymannkendall", "pymannkendall"],
  ["sklearn", "scikit-learn"],
]);

/**
 * Installing packages needs an index to fetch them from. A kernel served
 * without one still runs code that only needs the standard library.
 */
const tryLoadPackage = async (pyodide: PyodideAPI, name: string) => {
  try {
    await pyodide.loadPackage(name, { messageCallback: loadMsgFilter() });
    return true;
  } catch (error) {
    console.warn(`Could not load the "${name}" package`, error);
    return false;
  }
};

export const tryLoadImportsOfLocallyImportedModules = async (
  pyodide: PyodideAPI,
  source: string,
  filename: string,
) => {
  await tryLoadPackage(pyodide, "micropip");
  const modules = await pyodide.runPythonAsync(
    code.recursivelyFindExternalImports(source, filename, [
      ...autoInstallableExternalPackages.keys(),
    ]),
  );
  const result = modules.toJs() as [string[], string[]];
  const toInstall = new Set(result[0]);
  const discoveredDirs = result[1];

  if (modules instanceof pyodide.ffi.PyProxy) modules.destroy();
  for (const mod of toInstall)
    if (autoInstallableExternalPackages.has(mod))
      await pyodide.runPythonAsync(
        code.micropipInstall(autoInstallableExternalPackages.get(mod)!),
      );
    else if (supported.has(mod)) await tryLoadPackage(pyodide, mod);
  tryResolveProblematicDependencies(pyodide, toInstall);
  return { toInstall, discoveredDirs };
};

export const addToSysPath = async (pyodide: PyodideAPI, path: string) =>
  pyodide.runPythonAsync(code.addToSysPath(path));
