import { createPackage } from "./pyright";
import { sourcesOf, textsOf, unzip } from "./wheels";

type Notifier = {
  sendNotification: (method: string, params: unknown) => Promise<void>;
};

/** Where packages' files live in the language server's filesystem. A search path, after the workspace. */
export const SITE_PACKAGES = "/site-packages";

/**
 * A package whose Python comes to more than this is left without types
 * rather than copied into the server and each of its workers. The biggest in
 * Pyodide's set that students reach for, sympy, is 16 million.
 */
export const MOST_CHARACTERS = 32_000_000;

/** What this reads of an entry in Pyodide's `pyodide-lock.json`. */
type Locked = {
  file_name: string;
  sha256: string;
  imports: string[];
  depends: string[];
  /** `package` is a distribution; the rest are the standard library's own pieces, or C libraries. */
  package_type: string;
};

type Lock = { packages: Record<string, Locked> };

type Fetch = (url: string) => Promise<Response>;

const hex = (digest: ArrayBuffer) =>
  [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * THE TYPES OF THE PACKAGES THE KERNEL INSTALLS, given to the language server
 * when a file imports one.
 *
 * A package lives in the kernel -- Pyodide installs it into its own
 * filesystem, in its worker -- not in the workspace the server reads, so
 * `import numpy` resolved to nothing, and nothing of numpy completed or
 * hovered. This reads the same index the kernel does (`pyodide-lock.json`)
 * to learn which distribution installs an import, fetches that wheel from
 * the same address (so the browser's cache usually has it already), checks
 * it against the lock's hash, and hands the server its Python in one
 * notification (`pyright/createFile` with `files`, which `pyright-patch.js`
 * makes possible). Its dependencies follow, since a package's types are
 * written in theirs.
 *
 * Nothing is fetched until a file imports something the workspace does not
 * have, and each package is fetched once a page. What the lock does not list
 * -- the standard library, anything micropip installs from PyPI -- is left
 * as it was.
 */
export class PackageTypes {
  private index?: string;
  private provided!: () => void;
  private readonly ready = new Promise<void>((resolve) => (this.provided = resolve));
  private lock?: Promise<{ entries: Lock["packages"]; byImport: Map<string, string> } | undefined>;
  private readonly asked = new Map<string, Promise<void>>();
  private readonly delivering = new Map<string, Promise<void>>();

  constructor(
    private readonly client: () => Promise<Notifier>,
    private readonly get: Fetch = (url) => fetch(url),
  ) {}

  /**
   * Where the lock and the wheels are: a Pyodide index, as the kernel is
   * given it. The first one given is kept; until then, imports wait.
   */
  provide(indexURL: string) {
    if (this.index !== undefined) return;
    this.index = indexURL.endsWith("/") ? indexURL : `${indexURL}/`;
    this.provided();
  }

  /**
   * A module some file imports that the workspace does not have. Resolves
   * once its package's types are with the server, or once it is clear there
   * are none; never rejects. Asking again costs nothing.
   */
  want = (module: string): Promise<void> => {
    const top = module.split(".")[0];
    let asked = this.asked.get(top);
    if (!asked) this.asked.set(top, (asked = this.lookUp(top)));
    return asked;
  };

  private async lookUp(module: string) {
    await this.ready;
    const lock = await (this.lock ??= this.readLock());
    const name = lock?.byImport.get(module);
    if (lock && name) await this.deliver(name, lock.entries);
  }

  private async readLock() {
    try {
      const response = await this.get(`${this.index}pyodide-lock.json`);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const { packages } = (await response.json()) as Lock;
      const byImport = new Map<string, string>();
      for (const [name, entry] of Object.entries(packages))
        if (entry.package_type === "package")
          for (const module of entry.imports) byImport.set(module, name);
      return { entries: packages, byImport };
    } catch (error) {
      console.warn("Could not read the package index; installed packages will have no types", error);
      return undefined;
    }
  }

  private deliver(name: string, entries: Lock["packages"]): Promise<void> {
    let delivery = this.delivering.get(name);
    if (delivery) return delivery;
    const entry = entries[name];
    if (entry?.package_type !== "package") return Promise.resolve();
    delivery = Promise.all([
      this.deliverOne(name, entry),
      ...entry.depends.map((dependency) => this.deliver(dependency, entries)),
    ]).then(() => undefined);
    this.delivering.set(name, delivery);
    return delivery;
  }

  private async deliverOne(name: string, entry: Locked) {
    try {
      const response = await this.get(`${this.index}${entry.file_name}`);
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const digest = hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
      if (digest !== entry.sha256) throw new Error("the wheel does not match the lock's hash");

      const files = await textsOf(sourcesOf(unzip(bytes), entry.imports), SITE_PACKAGES);
      const paths = Object.keys(files);
      if (paths.length === 0) return;
      const characters = paths.reduce((sum, path) => sum + files[path].length, 0);
      if (characters > MOST_CHARACTERS)
        return console.warn(`Not typing "${name}": ${characters} characters of Python is more than ${MOST_CHARACTERS}`);

      await createPackage(await this.client(), `file://${paths[0]}`, files);
    } catch (error) {
      console.warn(`Could not give the editor "${name}"'s types`, error);
    }
  }
}

// ── tests ────────────────────────────────────────────────────────────────────
// Types, run by Vitest through suede.nests. A lock and wheels served from
// memory, and a language server stood in for by the notifications it is
// sent: see `packages.harness.ts`.
import type { Expect, Invoke } from "../../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { afterImports, afterIndexFails } from "./packages.harness";

declare namespace PackageTypes {
  /**
   * An import of a package sends its Python and its dependencies' -- each
   * package once, however often or however deeply it is imported --
   * under the site-packages root. The standard library's pieces and modules
   * the lock does not know send nothing, and nothing is fetched until an
   * index is provided.
   */
  export type OncePerPackage = Expect<
    Invoke<typeof afterImports, [modules: ["pandas", "numpy.linalg", "numpy", "ssl", "not_a_package"]]>,
    "=",
    {
      fetchedBeforeIndex: [];
      sent: [
        ["file:///site-packages/dateutil/__init__.py", ["/site-packages/dateutil/__init__.py"]],
        ["file:///site-packages/numpy/__init__.py", ["/site-packages/numpy/__init__.py", "/site-packages/numpy/linalg.pyi"]],
        ["file:///site-packages/pandas/__init__.py", ["/site-packages/pandas/__init__.py"]],
      ];
      fetched: ["pyodide-lock.json", "dateutil.whl", "numpy.whl", "pandas.whl"];
    }
  >;

  /** A wheel that does not match the lock's hash is not given to the server; nor is a missing one. */
  export type Checked = Expect<Invoke<typeof afterImports, [modules: ["tampered", "gone"]]>, "=", {
    fetchedBeforeIndex: [];
    sent: [];
    fetched: ["pyodide-lock.json", "gone.whl", "tampered.whl"];
  }>;

  /** With no index to read, imports resolve to nothing, and nothing is sent. */
  export type NoIndex = Expect<Invoke<typeof afterIndexFails, []>, "=", { settled: true; sent: 0 }>;
}
