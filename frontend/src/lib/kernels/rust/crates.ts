/**
 * The crates a Rust program may use: play.rust-lang.org's top 100 crates,
 * the Rust Cookbook's and their dependencies (351 in all, `rand`, `serde`,
 * `regex`, `itertools` and `rayon` among them), prebuilt by
 * rust-playground-inbrowser for the same rustc. `config/rust-kernel/vite.js`
 * puts them, checked, in `static/rust-crates/`: about 124 MB, a gzipped file
 * per library, far more than a page should download up front.
 *
 * So each is a lazy file in the kernel's filesystem, fetched when rustc first
 * opens it, which it does only for a crate the program names (`args`). What
 * is fetched is kept in Cache Storage for the next visit; the `?v=` of each
 * URL is its hash, so a new build of a crate is a new entry, and `prune`
 * drops the old ones.
 *
 * Adapted from `kernel/crates.js` of rust-playground-inbrowser (Apache-2.0;
 * see README.md). Runs in the toolchain's worker.
 */
import { File } from "./vendor/fs.js";

/** `index.json`, as the project's `crates/build.py` writes it. */
type Index = {
  /** `id` is the name a program uses: `rand_0_8_5` for a second version of rand. */
  crates: { name: string; version: string; id: string }[];
  /** For each crate a program may name, its files (`.rmeta`, then `.rlib`, or a proc macro's `.wasm`). */
  externs: Record<string, string[]>;
  /** Every file: its size unpacked and gzipped, the first 16 hex digits of the SHA-256 of the gzipped file, and the crate it belongs to ("rand 0.9.2"). */
  files: Record<string, { size: number; packed: number; hash: string; crate: string }>;
};

const BASE = new URL("/rust-crates/", self.location.origin);
const CACHE = "wsfs-aitutor-rust-crates";

/**
 * `bytes` unzipped. They may arrive unzipped already: vite's dev server sends
 * a `.gz` file with `Content-Encoding: gzip`, so the browser unzips it; the
 * built app's server sends the bytes as they are.
 */
const gunzip = async (bytes: Uint8Array) => {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>);
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

const fetchOk = async (url: string | URL) => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return response;
};

export class Crates {
  /** The crates in `index.json`, or null if the build has none. `onDownload("rand 0.9.2")` is called when a crate is first fetched from the network. */
  static async load(onDownload: (crate: string) => void) {
    let index: Index;
    try {
      const response = await fetch(new URL("index.json", BASE));
      if (!response.ok) return null;
      index = await response.json();
    } catch {
      return null;
    }
    // Not in every browser: without it, files are fetched (and kept by the HTTP cache) each visit.
    const cache = (await self.caches?.open(CACHE).catch(() => null)) ?? null;
    const crates = new Crates(index, cache, onDownload);
    await crates.prune();
    return crates;
  }

  /** The compressed files fetched this visit, by name. */
  private packed = new Map<string, Uint8Array>();
  /** The crates downloaded this visit, reported once each. */
  private downloaded = new Set<string>();

  private constructor(
    private index: Index,
    private cache: Cache | null,
    private onDownload: (crate: string) => void,
  ) {}

  /** The crates programs can use. */
  get list() {
    return this.index.crates;
  }

  private url(name: string) {
    return new URL(`${name}.gz?v=${this.index.files[name].hash}`, BASE).href;
  }

  /**
   * Every file, in `fs` under `dir`. They are evictable: a program reads a
   * library into its own memory, so the filesystem's copy is dropped when
   * rustc closes it, and unpacked again from `packed` the next time.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mount(fs: any, dir: string) {
    const folder = fs.mkdirp(dir);
    for (const [name, { size }] of Object.entries(this.index.files))
      folder.entries.set(name, File.lazy(async () => gunzip(await this.fetch(name)), size, { evictable: true }));
  }

  /**
   * rustc's arguments for a crate whose sources are `texts`: `--extern` for
   * each crate they name, and no other. rustc opens every crate it is given
   * when it looks for something to suggest for a name it cannot resolve, so
   * giving it all 351 would download them all for a typo.
   */
  args(dir: string, texts: string[]) {
    const words = new Set(texts.join("\n").match(/[A-Za-z_][A-Za-z0-9_]*/g));
    const args = ["-L", `dependency=${dir}`, "-Zwasm-proc-macros"];
    for (const [id, files] of Object.entries(this.index.externs)) {
      if (!words.has(id)) continue;
      for (const file of files) args.push("--extern", `${id}=${dir}/${file}`);
    }
    return args;
  }

  /** A file, compressed: from this visit, the cache, or the network. */
  private async fetch(name: string) {
    const kept = this.packed.get(name);
    if (kept) return kept;
    const url = this.url(name);
    let response = await this.cache?.match(url);
    if (!response) {
      const { crate } = this.index.files[name];
      if (!this.downloaded.has(crate)) {
        this.downloaded.add(crate);
        this.onDownload(crate);
      }
      response = await fetchOk(url);
      await this.cache?.put(url, response.clone()).catch(() => {});
    }
    const packed = new Uint8Array(await response.arrayBuffer());
    this.packed.set(name, packed);
    return packed;
  }

  /** Drop what the cache has of other builds of the crates. */
  private async prune() {
    if (!this.cache) return;
    const current = new Set(Object.keys(this.index.files).map((name) => this.url(name)));
    for (const request of await this.cache.keys()) if (!current.has(request.url)) await this.cache.delete(request);
  }
}
