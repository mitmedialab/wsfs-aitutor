/**
 * Running Python leaves no file the student didn't write, and every kind of
 * import still works. In a real browser, with no model.
 *
 *   A. The kernel itself, imported from the app's source, run over files in
 *      memory: a fresh kernel for each run, as the workspace's pool gives
 *      one. Each run imports one way, and afterwards the files are exactly
 *      the ones it was given:
 *        - a module beside the run file
 *        - a folder with its own `__init__.py`, and one without
 *        - a run file in a folder, importing from the top and from beside it
 *        - numpy, imported by the run file, by a module beside it, and by a
 *          module in a folder: found and installed before the run
 *        - a run file in a folder named `statistics` still gets the
 *          standard library's (an `__init__.py` made the folder hide it)
 *   B. A student's workspace: a run of `main.py` that imports a file beside
 *      it prints what it should, and no `__init__.py` appears in the file
 *      tree or on the server.
 *
 * IMPORTS THE APP'S OWN SOURCE, through the vite dev server (`/src/...`), so
 * it needs the stack up in development, not a built frontend. The first run
 * downloads Pyodide and numpy, which takes a while.
 *
 *   node e2e/browser/run-imports.mjs
 */
import { files, runCode } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open } = await session("run-imports", { tabs: 1 });
const [page] = pages;

/** Each case: the files, which one is run, and what it should print. */
const CASES = {
  beside: {
    files: { "main.py": "import helper\nprint(helper.X)\n", "helper.py": "X = 'beside'\n" },
    run: "main.py",
    printed: "beside",
  },
  "a folder with its own __init__.py": {
    files: {
      "main.py": "import pkg\nfrom pkg import mod\nprint(mod.Y, pkg.KIND)\n",
      "pkg/__init__.py": "KIND = 'regular'\n",
      "pkg/mod.py": "Y = 'in pkg'\n",
    },
    run: "main.py",
    printed: "in pkg regular",
  },
  "a folder without __init__.py": {
    files: {
      "main.py": "from ns import mod\nimport ns.deep.leaf\nprint(mod.Z, ns.deep.leaf.W)\n",
      "ns/mod.py": "Z = 'in ns'\n",
      "ns/deep/leaf.py": "W = 'leaf'\n",
    },
    run: "main.py",
    printed: "in ns leaf",
  },
  "a run file in a folder, importing from the top": {
    files: {
      "sub/run.py": "import helper\nfrom ns import mod\nprint(helper.X, mod.Z)\n",
      "helper.py": "X = 'top'\n",
      "ns/mod.py": "Z = 'ns'\n",
    },
    run: "sub/run.py",
    printed: "top ns",
  },
  "a run file in a folder, importing from beside it": {
    files: { "sub/run.py": "import near\nprint(near.V)\n", "sub/near.py": "V = 'near'\n" },
    run: "sub/run.py",
    printed: "near",
  },
  "numpy, by the run file": {
    files: { "main.py": "import numpy as np\nprint(int(np.arange(4).sum()))\n" },
    run: "main.py",
    printed: "6",
  },
  "numpy, by a module beside it": {
    files: {
      "main.py": "import stats\nprint(stats.total([1, 2, 3]))\n",
      "stats.py": "import numpy\n\ndef total(xs):\n    return int(numpy.sum(xs))\n",
    },
    run: "main.py",
    printed: "6",
  },
  "numpy, by a module in a folder": {
    files: {
      "main.py": "from tools.stats import total\nprint(total([2, 3]))\n",
      "tools/stats.py": "import numpy\n\ndef total(xs):\n    return int(numpy.sum(xs))\n",
    },
    run: "main.py",
    printed: "5",
  },
  "a run file in a folder named statistics": {
    files: { "statistics/first.py": "import statistics\nprint(statistics.mean([1, 2, 3]))\n" },
    run: "statistics/first.py",
    printed: "2",
  },
};

try {
  // ── A ─────────────────────────────────────────────────────────────────
  const runs = () => page.evaluate(async (cases) => {
    const { Kernel } = await import("/src/lib/kernels/python/index.ts");
    const { scratch } = await import("/src/lib/tutor/scratch.ts");
    const said = (outputs) =>
      outputs
        .map((one) =>
          one.output_type === "stream"
            ? [one.text].flat().join("")
            : one.output_type === "error"
              ? `${one.ename}: ${one.evalue}\n`
              : "",
        )
        .join("")
        .trim();
    const results = {};
    for (const [name, { files, run }] of Object.entries(cases)) {
      const held = new Map(Object.entries(files));
      const kernel = new Kernel(Kernel.Environment({ fs: Kernel.ReadWriteFileSystem(scratch(held)) }));
      try {
        const outputs = await kernel.run({ code: files[run], path: run }).result;
        results[name] = {
          printed: said(outputs),
          added: [...held.keys()].filter((path) => !(path in files)).sort(),
          changed: Object.keys(files).filter((path) => held.get(path) !== files[path]),
        };
      } finally {
        kernel.dispose();
      }
    }
    return results;
  }, CASES);
  // A page that reloads under the runs (the dev server, after a change to the
  // source) takes them with it; they change nothing kept, so run them again.
  const ran = await runs().catch(async (error) => {
    if (!/context was destroyed/.test(String(error))) throw error;
    await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
    return runs();
  });

  for (const [name, { printed }] of Object.entries(CASES)) {
    const one = ran[name];
    check(one.printed === printed, `A. ${name}: prints ${JSON.stringify(printed)}`, JSON.stringify(one.printed));
    check(
      one.added.length === 0 && one.changed.length === 0,
      `A. ${name}: leaves the files as they were`,
      JSON.stringify({ added: one.added, changed: one.changed }),
    );
  }

  // ── B ─────────────────────────────────────────────────────────────────
  await create("helper.py", "X = 21\n");
  await open(page, "main.py");
  const out = await runCode(page, "import helper\nprint('ran', helper.X * 2)");
  check(out.includes("ran 42"), "B. main.py imports helper.py beside it, in the workspace", JSON.stringify(out));
  // What a run writes reaches the tree and the server within a moment; give it several.
  const appeared = await until(page, async () => (await files(page)).includes("__init__.py"), 8_000);
  check(!appeared, "B. and no __init__.py appears in the file tree", JSON.stringify(await files(page)));
  check((await stored("__init__.py")) === undefined, "B. nor on the server");

  check(errors.length === 0, "no page errors", errors);
} catch (error) {
  check(false, "ran to the end", error?.stack ?? String(error));
} finally {
  await browser.close();
}
process.exit(finish());
