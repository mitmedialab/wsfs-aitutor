/**
 * What `packages.ts`'s tests call: a Pyodide index served from memory -- its
 * lock and its wheels, built by `wheels.harness.ts` -- and a language server
 * stood in for by the notifications it is sent. Imported by `packages.ts` as
 * a type only.
 */
import { PackageTypes } from "./packages";
import { zip } from "./wheels.harness";

const INDEX = "https://index.example.edu/pyodide/";

const sha256 = async (bytes: Uint8Array) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

const wheel = (names: string[]) => zip(names.map((name) => ({ name, text: `# ${name}\n`, deflated: true })));

/**
 * An index of five distributions and one standard-library module. `tampered`
 * is served with bytes its hash does not match, and `gone` is not served.
 */
const served = async () => {
  const wheels: Record<string, Uint8Array> = {
    "pandas.whl": await wheel(["pandas/__init__.py", "pandas-2.3.3.dist-info/METADATA"]),
    "numpy.whl": await wheel(["numpy/__init__.py", "numpy/linalg.pyi", "numpy/_core.so"]),
    "dateutil.whl": await wheel(["dateutil/__init__.py"]),
    "tampered.whl": await wheel(["tampered/__init__.py"]),
    "ssl.whl": await wheel(["ssl.py"]),
  };
  const entry = async (file: string, imports: string[], depends: string[] = [], type = "package") => ({
    file_name: file,
    sha256: wheels[file] ? await sha256(wheels[file]) : "0".repeat(64),
    imports,
    depends,
    package_type: type,
  });
  const lock = {
    packages: {
      pandas: await entry("pandas.whl", ["pandas"], ["numpy", "python-dateutil"]),
      numpy: await entry("numpy.whl", ["numpy"]),
      "python-dateutil": await entry("dateutil.whl", ["dateutil"]),
      tampered: await entry("tampered.whl", ["tampered"]),
      gone: await entry("gone.whl", ["gone"]),
      ssl: await entry("ssl.whl", ["ssl"], [], "cpython_module"),
    },
  };
  wheels["tampered.whl"] = await wheel(["tampered/__init__.py", "tampered/extra.py"]);

  const fetched: string[] = [];
  const get = async (url: string) => {
    const file = url.slice(INDEX.length);
    fetched.push(file);
    if (file === "pyodide-lock.json") return new Response(JSON.stringify(lock));
    const bytes = wheels[file];
    return bytes ? new Response(bytes as BodyInit) : new Response("Not Found", { status: 404 });
  };
  return { get, fetched };
};

const listening = () => {
  const sent: [uri: string, paths: string[]][] = [];
  const client = {
    sendNotification: async (_method: string, params: unknown) => {
      const { uri, files } = params as { uri: string; files: Record<string, string> };
      sent.push([uri, Object.keys(files).sort()]);
    },
  };
  return { sent, client };
};

/** What is fetched and sent when `modules` are imported, the index given only after the first. */
export const afterImports = async (modules: string[]) => {
  const { get, fetched } = await served();
  const { sent, client } = listening();
  const packages = new PackageTypes(async () => client, get);

  const first = packages.want(modules[0]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const fetchedBeforeIndex = [...fetched];
  packages.provide(INDEX);
  await Promise.all([first, ...modules.slice(1).map(packages.want), ...modules.map(packages.want)]);

  return {
    fetchedBeforeIndex,
    sent: sent.sort(([a], [b]) => a.localeCompare(b)),
    fetched: fetched.sort((a, b) => (a === "pyodide-lock.json" ? -1 : b === "pyodide-lock.json" ? 1 : a.localeCompare(b))),
  };
};

/** An index whose lock cannot be fetched. */
export const afterIndexFails = async () => {
  const { sent, client } = listening();
  const packages = new PackageTypes(async () => client, async () => new Response("", { status: 500 }));
  packages.provide(INDEX);
  await packages.want("numpy");
  return { settled: true, sent: sent.length };
};
