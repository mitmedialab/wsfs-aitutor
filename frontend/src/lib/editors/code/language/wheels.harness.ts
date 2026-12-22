/**
 * What `wheels.ts`'s tests call: wheels built here, in memory, by a minimal
 * zip writer, so that nothing is downloaded and every case is visible in this
 * file. Imported by `wheels.ts` as a type only.
 */
import { sourcesOf, unzip } from "./wheels";

const STORED = 0;
const DEFLATED = 8;

const deflate = async (bytes: Uint8Array) => {
  const stream = new Response(bytes as BodyInit).body!.pipeThrough(
    new CompressionStream("deflate-raw"),
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

type Item = { name: string; text?: string; deflated?: boolean };

/**
 * A zip of `items`, each stored or deflated as it says; an item with no text
 * is a directory. CRCs are left zero: the reader never checks them. Every
 * local header carries an extra field the directory does not, as real
 * archivers often write, so the reader must take the local header's lengths.
 */
export const zip = async (items: Item[]) => {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;

  for (const { name, text, deflated } of items) {
    const raw = encoder.encode(text ?? "");
    const data = deflated ? await deflate(raw) : raw;
    const nameBytes = encoder.encode(text === undefined && !name.endsWith("/") ? `${name}/` : name);
    const extra = new Uint8Array(4);

    const local = new Uint8Array(30 + nameBytes.length + extra.length + data.length);
    const l = new DataView(local.buffer);
    l.setUint32(0, 0x04034b50, true);
    l.setUint16(8, deflated ? DEFLATED : STORED, true);
    l.setUint32(18, data.length, true);
    l.setUint32(22, raw.length, true);
    l.setUint16(26, nameBytes.length, true);
    l.setUint16(28, extra.length, true);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length + extra.length);

    const entry = new Uint8Array(46 + nameBytes.length);
    const d = new DataView(entry.buffer);
    d.setUint32(0, 0x02014b50, true);
    d.setUint16(10, deflated ? DEFLATED : STORED, true);
    d.setUint32(20, data.length, true);
    d.setUint32(24, raw.length, true);
    d.setUint16(28, nameBytes.length, true);
    d.setUint32(42, offset, true);
    entry.set(nameBytes, 46);

    locals.push(local);
    directory.push(entry);
    offset += local.length;
  }

  const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, items.length, true);
  e.setUint16(10, items.length, true);
  e.setUint32(12, directorySize, true);
  e.setUint32(16, offset, true);

  const whole = new Uint8Array(offset + directorySize + end.length);
  let at = 0;
  for (const part of [...locals, ...directory, end]) {
    whole.set(part, at);
    at += part.length;
  }
  return whole;
};

/** A stored file, a deflated one, and the directory between them, read back. */
export const readBack = async () => {
  const bytes = await zip([
    { name: "numpy/__init__.py", text: "import numpy.linalg\n" },
    { name: "numpy/linalg" },
    { name: "numpy/linalg/__init__.pyi", text: "def norm(x: object) -> float: ...\n", deflated: true },
  ]);
  const decoder = new TextDecoder();
  return Promise.all(unzip(bytes).map(async (entry) => [entry.name, decoder.decode(await entry.read())]));
};

export const readNotAZip = () => unzip(new TextEncoder().encode("<html>Not Found</html>".padEnd(64)));

/** Which entries of a numpy-like wheel `sourcesOf` keeps for `imports`. */
export const kept = async (imports: string[]) => {
  const names = [
    "numpy/__init__.py",
    "numpy/__init__.pyi",
    "numpy/py.typed",
    "numpy/linalg/linalg.py",
    "numpy/linalg/_umath_linalg.cpython-313-wasm32-emscripten.so",
    "numpy/core/data.txt",
    "numpy/tests/test_numpy.py",
    "numpy-2.2.5.dist-info/METADATA",
    "numpy-2.2.5.dist-info/RECORD",
    "numpyish/other.py",
    "six.py",
    "pandas-stubs/core.pyi",
  ];
  const bytes = await zip(names.map((name) => ({ name, text: "" })));
  return sourcesOf(unzip(bytes), imports).map(({ name }) => name).sort();
};
