/**
 * The page's one Go interpreter: yaegi, built to WebAssembly by the frontend's
 * build from `config/go-kernel/` (see `config/go-kernel/vite.js`).
 *
 * Fetched and compiled the first time someone has a Go file open, and kept
 * for the life of the page: every run instantiates the same module in a fresh
 * worker, which takes a fraction of a second. 37 MB, served compressed (about
 * 8 MB) and cached by the browser like any other asset of a build.
 */

/**
 * `new URL(…, import.meta.url)` rather than an `?url` import: Vite emits the
 * file into a build, and serves it in development, either way; but tests and
 * type checks then need no built file in the checkout.
 */
const URL_OF_INTERPRETER = new URL("./yaegi.wasm", import.meta.url).href;

let compiled: Promise<WebAssembly.Module> | undefined;

/** Whether the interpreter has been fetched in this page already. */
export const isLoaded = () => compiled !== undefined;

/** The compiled interpreter, fetching it if no one has yet. */
export const interpreter = (): Promise<WebAssembly.Module> =>
  (compiled ??= (async () => {
    const response = await fetch(URL_OF_INTERPRETER);
    if (!response.ok)
      throw new Error(`could not fetch the Go interpreter (${response.status})`);
    // Streaming needs `application/wasm`; anything else is compiled whole.
    if (response.headers.get("Content-Type")?.startsWith("application/wasm"))
      return WebAssembly.compileStreaming(response);
    return WebAssembly.compile(await response.arrayBuffer());
  })().catch((reason) => {
    // A failed fetch is tried again at the next run, not remembered.
    compiled = undefined;
    throw reason;
  }));

/** Fetch it now rather than at the first Run. */
export const warm = () => {
  interpreter().catch(() => {});
};

/** The `.go` files this kernel runs. */
export const GO = /\.go$/i;

/**
 * How the interpreter is started on the file at `path` (relative to the
 * workspace root): the workspace is its current directory, `/work`. The
 * interpreter runs the file's folder as one package, as `go run .` would.
 */
export const invocation = (path: string) => ({
  args: ["yaegi", path],
  // Go under WASI resolves relative paths against PWD, not a preopen's name.
  env: ["PWD=/work"],
  directory: "/work",
});
