import { version } from "pyodide/package.json";

/**
 * Where Pyodide's own runtime files and its packages are served from. Its own
 * module, read from the package's manifest, so the page can name it (for the
 * editor's package types) without loading Pyodide itself.
 */
export const defaultIndexURL = `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;
