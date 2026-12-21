/// <reference types="node" />

/**
 * Builds the Go kernel's interpreter, `src/lib/kernels/go/yaegi.wasm`, from
 * `config/go-kernel/yaegi/` (yaegi, pinned in its go.mod, with a small main).
 *
 * The file is made, not committed: 37 MB of build output has no place in git,
 * and building it is a second or two once Go is at hand. It is rebuilt when
 * the sources it is made from change (their hash is kept beside it), so
 * nothing needs doing by hand after a pull.
 *
 * GO: the one on PATH if there is one, told to use exactly GO_VERSION (Go
 * 1.21 and later fetch that release themselves, checked against Go's
 * checksum database). Otherwise GO_VERSION is downloaded from go.dev into
 * `frontend/.go-kernel/` (gitignored) and checked against the SHA-256 below
 * before it is unpacked. Either way the build needs the network once, as
 * `npm install` does; after that it does not.
 *
 * WHEN: before anything else in a build or a dev server, since the kernel
 * imports the file. A failure fails the build, and in development is printed
 * and leaves Go unrunnable rather than stopping the server. Vitest and
 * `svelte-kit sync` skip it: neither loads the file.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { arch, platform } from "node:os";
import { dirname as directoryOf, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = directoryOf(fileURLToPath(import.meta.url));
const SOURCES = join(HERE, "yaegi");
const FRONTEND = resolve(HERE, "../..");
const OUTPUT = join(FRONTEND, "src/lib/kernels/go/yaegi.wasm");
const STAMP = OUTPUT + ".sources";
// Not under node_modules: `npm ci` empties that on every production build.
const CACHE = join(FRONTEND, ".go-kernel");

/** The release yaegi v0.16.3 knows the standard library of (1.21 and 1.22). */
export const GO_VERSION = "go1.22.12";

/**
 * From https://go.dev/dl/?mode=json&include=all, for GO_VERSION.
 * @type {Record<string, string>}
 */
const SHA256 = {
  "linux-amd64": "4fa4f869b0f7fc6bb1eb2660e74657fbf04cdd290b5aef905585c86051b34d43",
  "linux-arm64": "fd017e647ec28525e86ae8203236e0653242722a7436929b1f775744e26278e7",
  "darwin-amd64": "e7bbe07e96f0bd3df04225090fe1e7852ed33af37c43a23e16edbbb3b90a5b7c",
  "darwin-arm64": "416c35218edb9d20990b5d8fc87be655d8b39926f15524ea35c66ee70273050d",
};

/** What the output is made from, hashed: the stamp it is checked against. */
const sourcesHash = () => {
  const hash = createHash("sha256").update(GO_VERSION);
  for (const name of readdirSync(SOURCES).sort())
    hash.update(name).update(readFileSync(join(SOURCES, name)));
  return hash.digest("hex");
};

/** @param {string} hash */
const upToDate = (hash) =>
  existsSync(OUTPUT) && existsSync(STAMP) && readFileSync(STAMP, "utf8") === hash;

const goOnPath = () => {
  const found = spawnSync("go", ["version"], { encoding: "utf8" });
  return found.status === 0 ? "go" : undefined;
};

/** GO_VERSION from go.dev into the cache, checked, unless it is there already. */
const downloadGo = async () => {
  const go = join(CACHE, GO_VERSION, "go/bin/go");
  if (existsSync(go)) return go;
  /** @type {Record<string, string>} */
  const oses = { linux: "linux", darwin: "darwin" };
  /** @type {Record<string, string>} */
  const cpus = { x64: "amd64", arm64: "arm64" };
  const os = oses[platform()];
  const cpu = cpus[arch()];
  const key = `${os}-${cpu}`;
  const expected = SHA256[key];
  if (!expected)
    throw new Error(`no Go on PATH, and no pinned ${GO_VERSION} download for ${platform()}/${arch()}: install Go 1.21 or later`);
  const url = `https://go.dev/dl/${GO_VERSION}.${key}.tar.gz`;
  console.log(`[go-kernel] downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected)
    throw new Error(`${url}: SHA-256 ${actual}, expected ${expected}; not unpacked`);
  const into = join(CACHE, `${GO_VERSION}.partial`);
  rmSync(into, { recursive: true, force: true });
  mkdirSync(into, { recursive: true });
  const tarball = join(into, "go.tar.gz");
  writeFileSync(tarball, archive);
  const unpacked = spawnSync("tar", ["-xzf", tarball, "-C", into], { stdio: "inherit" });
  if (unpacked.status !== 0) throw new Error(`could not unpack ${tarball}`);
  rmSync(tarball);
  rmSync(join(CACHE, GO_VERSION), { recursive: true, force: true });
  renameSync(into, join(CACHE, GO_VERSION));
  return go;
};

/** Build the interpreter if its sources changed since it was last built. */
export const buildGoKernel = async () => {
  const hash = sourcesHash();
  if (upToDate(hash)) return;
  const go = goOnPath() ?? (await downloadGo());
  console.log(`[go-kernel] building ${OUTPUT} with ${GO_VERSION}`);
  mkdirSync(directoryOf(OUTPUT), { recursive: true });
  const partial = OUTPUT + ".partial";
  const built = spawnSync(
    go,
    ["build", "-trimpath", "-ldflags=-s -w", "-o", partial, "."],
    {
      cwd: SOURCES,
      stdio: "inherit",
      env: {
        ...process.env,
        GOOS: "wasip1",
        GOARCH: "wasm",
        // The exact release, whichever Go is on PATH (`go` fetches it).
        GOTOOLCHAIN: GO_VERSION,
        GOFLAGS: "-mod=readonly",
        GOCACHE: process.env.GOCACHE ?? join(CACHE, "build"),
        GOMODCACHE: process.env.GOMODCACHE ?? join(CACHE, "mod"),
        GOPATH: process.env.GOPATH ?? join(CACHE, "path"),
      },
    },
  );
  if (built.status !== 0) throw new Error(`go build failed (status ${built.status})`);
  renameSync(partial, OUTPUT);
  writeFileSync(STAMP, hash);
};

/** @return {import('vite').Plugin} */
export const goKernel = () => ({
  name: "go-kernel",
  async buildStart() {
    if (process.env.VITEST) return;
    try {
      await buildGoKernel();
    } catch (error) {
      if (this.meta.watchMode) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[go-kernel] Go programs will not run: ${message}`);
        return;
      }
      throw error;
    }
  },
});
