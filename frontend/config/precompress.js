/**
 * Compress a build's hashed files (`_app/immutable/`) beside themselves, as
 * `x.js.zst` and `x.js.gz`, for Caddy to send as they are (backend/Caddyfile).
 *
 *   node frontend/config/precompress.js <build>
 *
 * Compressed as it was sent, a class opening C++ together kept a processor
 * busy for a second each on the same 75 MB compiler. A file that hardly
 * shrinks (a font, a `.gz`) gets neither.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { constants, gzip, zstdCompress } from "node:zlib";

/** Past 12, zstd takes ten times as long to save another tenth. */
const COMPRESSED = {
  ".zst": (/** @type {Buffer} */ bytes) =>
    promisify(zstdCompress)(bytes, { params: { [constants.ZSTD_c_compressionLevel]: 12 } }),
  ".gz": (/** @type {Buffer} */ bytes) => promisify(gzip)(bytes, { level: 9 }),
};

/** Bytes. Smaller, and it fits in a packet either way. */
const SMALLEST = 1024;

const folder = join(process.argv[2], "_app", "immutable");
const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
let [before, after] = [0, 0];

for (const file of files) {
  const path = join(file.parentPath, file.name);
  const bytes = await readFile(path);
  if (bytes.length < SMALLEST) continue;
  for (const [suffix, compress] of Object.entries(COMPRESSED)) {
    const compressed = await compress(bytes);
    if (compressed.length > bytes.length * 0.9) break;
    await writeFile(path + suffix, compressed);
    if (suffix === ".zst") [before, after] = [before + bytes.length, after + compressed.length];
  }
}

const mb = (/** @type {number} */ bytes) => `${Math.round(bytes / 1e6)} MB`;
console.log(`  compressed: ${mb(before)} to ${mb(after)}`);
