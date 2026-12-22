/**
 * READING A PACKAGE'S PYTHON OUT OF ITS WHEEL, so the language server can see
 * a package the kernel installs (`packages.ts`).
 *
 * A wheel is a zip. This reads only what that needs: the central directory at
 * the end, which lists every entry, and then the entries asked for, inflated
 * with the browser's own `DecompressionStream`. No zip library, and no file
 * is inflated that the language server will not be given.
 */

/** One file in a zip: its name, its size once inflated, and how to read it. */
export type ZipEntry = {
  name: string;
  size: number;
  read: () => Promise<Uint8Array>;
};

const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;
/** The end record is 22 bytes, then a comment of at most this many. */
const MOST_COMMENT = 0xffff;
/** What a zip64 archive puts where a size or offset would be. Wheels are never that big. */
const ZIP64 = 0xffffffff;

const endOfDirectory = (view: DataView) => {
  const last = view.byteLength - 22;
  for (let at = last; at >= Math.max(0, last - MOST_COMMENT); at--)
    if (view.getUint32(at, true) === END_OF_DIRECTORY) return at;
  throw new Error("not a zip: no end of central directory");
};

const inflate = async (bytes: Uint8Array) => {
  const stream = new Response(bytes as BodyInit).body!.pipeThrough(
    new DecompressionStream("deflate-raw"),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

/**
 * The entries of a zip, directories left out. Reading one inflates it then;
 * listing them costs only the central directory.
 */
export const unzip = (bytes: Uint8Array): ZipEntry[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = endOfDirectory(view);
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  if (at === ZIP64) throw new Error("zip64 archives are not read");
  const names = new TextDecoder();
  const entries: ZipEntry[] = [];

  for (let index = 0; index < count; index++) {
    if (view.getUint32(at, true) !== DIRECTORY_ENTRY)
      throw new Error("not a zip: a broken central directory");
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith("/")) continue;
    if ([compressed, size, local].includes(ZIP64))
      throw new Error("zip64 archives are not read");

    const read = async () => {
      if (view.getUint32(local, true) !== LOCAL_HEADER)
        throw new Error(`not a zip: no header for ${name}`);
      // The local header's own name and extra lengths, which need not match the directory's.
      const start =
        local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = bytes.subarray(start, start + compressed);
      if (method === STORED) return data;
      if (method === DEFLATED) return inflate(data);
      throw new Error(`${name} is compressed in a way this does not read (${method})`);
    };
    entries.push({ name, size, read });
  }
  return entries;
};

/** What a top-level entry in a wheel is the import name of: `numpy/…`, `six.py`, `foo-stubs/…`. */
const importNameOf = (name: string) => {
  const top = name.split("/")[0];
  const module = name.includes("/") ? top : top.replace(/\.pyi?$/, "");
  return module.replace(/-stubs$/, "");
};

const isPython = (name: string) => /\.pyi?$/.test(name) || name.endsWith("/py.typed");

/** Tests are no part of a package's interface, and Pyodide mostly strips them anyway. */
const isTest = (name: string) => /(^|\/)tests?\//.test(name);

/**
 * The entries the language server wants from a wheel that installs `imports`:
 * every `.py` and `.pyi` under them, and their `py.typed` markers.
 *
 * Sources are kept even beside a stub. The server takes types from the stub,
 * but goes to the source for the docstring a stub leaves out (pyplot's and
 * most of numpy's), and calls a stub with no source a missing module.
 * Metadata, compiled extensions, data and tests are left behind.
 */
export const sourcesOf = (entries: ZipEntry[], imports: readonly string[]) => {
  const wanted = new Set(imports);
  return entries.filter(
    ({ name }) => wanted.has(importNameOf(name)) && isPython(name) && !isTest(name),
  );
};

/** Each entry's text, by `under` joined to its name. */
export const textsOf = async (entries: ZipEntry[], under: string) => {
  const decoder = new TextDecoder();
  const texts = await Promise.all(
    entries.map(async (entry) => [`${under}/${entry.name}`, decoder.decode(await entry.read())] as const),
  );
  return Object.fromEntries(texts);
};

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. Each builds a small wheel in
// memory, stored and deflated both: see `wheels.harness.ts`.
import type { Expect, Invoke, Throws } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { kept, readBack, readNotAZip } from "./wheels.harness";

declare namespace unzip {
  /** What went in comes back out, whether the entry was stored or deflated, and directories are not entries. */
  export type RoundTrip = Expect<
    Invoke<typeof readBack, []>,
    "=",
    [["numpy/__init__.py", "import numpy.linalg\n"], ["numpy/linalg/__init__.pyi", "def norm(x: object) -> float: ...\n"]]
  >;

  /** Bytes that are not a zip say so, rather than yielding nothing. */
  export type NotAZip = Throws<Invoke<typeof readNotAZip, []>, "not a zip">;
}

declare namespace sourcesOf {
  /**
   * The package's Python, stubs and markers, under each name it installs --
   * a single-file module included -- and nothing else: not its metadata, its
   * compiled extension, its data, its tests, nor another package's files.
   */
  export type OnlyThePython = Expect<
    Invoke<typeof kept, [imports: ["numpy", "six"]]>,
    "=",
    ["numpy/__init__.py", "numpy/__init__.pyi", "numpy/linalg/linalg.py", "numpy/py.typed", "six.py"]
  >;

  /** A stub-only distribution's files count as the package they stub. */
  export type Stubs = Expect<Invoke<typeof kept, [imports: ["pandas"]]>, "=", ["pandas-stubs/core.pyi"]>;
}
