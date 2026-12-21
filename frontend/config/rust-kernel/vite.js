/// <reference types="node" />

/**
 * Puts the Rust toolchain where the Rust kernel's worker finds it,
 * `src/lib/kernels/rust/toolchain/`: rustc (with Cranelift) and the Wild
 * linker compiled to WebAssembly, and the standard library for
 * wasm32-wasip1-threads, as rust-playground-inbrowser builds them
 * (Apache-2.0; see `src/lib/kernels/rust/README.md`).
 *
 * Downloaded, not built: building rustc for WebAssembly takes hours and some
 * 32 GB of memory. The files come from the project's published site at a
 * pinned commit and are checked against the SHA-256s below before they are
 * used, so a changed file fails the build rather than reaching a page. They
 * are kept in `frontend/.rust-kernel/` (gitignored), so the network is needed
 * once, as `npm install` needs it.
 *
 * WHEN: before anything else in a build or a dev server. A failure fails the
 * build, and in development is printed and leaves Rust unrunnable rather than
 * stopping the server. Vitest and `svelte-kit sync` skip it.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname as directoryOf, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = directoryOf(fileURLToPath(import.meta.url));
const FRONTEND = resolve(HERE, "../..");
const OUTPUT = join(FRONTEND, "src/lib/kernels/rust/toolchain");
// Not under node_modules: `npm ci` empties that on every production build.
const CACHE = join(FRONTEND, ".rust-kernel");

/** The published site's commit the files are taken from (rust nightly-2026-10-19). */
export const COMMIT = "47377dd2ff6b725548e7847e7bd9a37efeed2c96";
const BASE = `https://raw.githubusercontent.com/ryancbuckley/rust-playground-inbrowser-site/${COMMIT}/dist`;

/** @type {Record<string, string>} */
const SHA256 = {
  "rustc.wasm.gz":
    "57a83e028447192f4d7216afb02f3f2fcd0f124c2f0d0c6c3e28d909ba640f57",
  "wild.wasm.gz":
    "695aa352be33b9fe9249a8bb50bee408daa58a06f4ba43562091cffc1a046e5a",
  "sysroot.bundle":
    "d0315512f7bb053253e4ff5a875d7c754ae2a53a692bc249448c1166229a2f56",
  // The licenses of everything compiled into the files above.
  "licenses.html":
    "aa6a601f373699fd60988e73fbf0ea9fd216f9429f09ddb8cdb8b4781d0a97b2",
};

/** @param {string} path */
const sha256Of = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** One file into the cache, checked, unless it is there already. */
const fetchChecked = async (/** @type {string} */ name) => {
  const into = join(CACHE, COMMIT);
  const path = join(into, name);
  if (existsSync(path) && sha256Of(path) === SHA256[name]) return path;
  mkdirSync(into, { recursive: true });
  const url = `${BASE}/${name}`;
  console.log(`[rust-kernel] downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== SHA256[name])
    throw new Error(
      `${url}: SHA-256 ${actual}, expected ${SHA256[name]}; not used`,
    );
  writeFileSync(`${path}.partial`, bytes);
  renameSync(`${path}.partial`, path);
  return path;
};

/** The toolchain into `OUTPUT`, unless it is there already, as pinned. */
export const placeRustToolchain = async () => {
  const stamp = join(OUTPUT, ".commit");
  if (existsSync(stamp) && readFileSync(stamp, "utf8") === COMMIT) return;
  const paths = await Promise.all(Object.keys(SHA256).map(fetchChecked));
  mkdirSync(OUTPUT, { recursive: true });
  for (const path of paths)
    copyFileSync(path, join(OUTPUT, path.split("/").pop() ?? ""));
  writeFileSync(stamp, COMMIT);
};

/** @return {import('vite').Plugin} */
export const rustKernel = () => ({
  name: "rust-kernel",
  async buildStart() {
    if (process.env.VITEST) return;
    try {
      await placeRustToolchain();
    } catch (error) {
      if (this.meta.watchMode) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[rust-kernel] Rust programs will not run: ${message}`);
        return;
      }
      throw error;
    }
  },
});
