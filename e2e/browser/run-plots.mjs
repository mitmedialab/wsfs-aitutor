/**
 * A Python kernel loads matplotlib when something in the workspace could want
 * it, and not otherwise: it is two thirds of what a first run downloads. In a
 * real browser, with no model. See `needs_matplotlib.py`.
 *
 * Each case is a workspace in memory and the runs made in one kernel over it:
 *   - programs of Python's own modules and the workspace's: no matplotlib
 *     is loaded, and `io` and `base64` are still there with no import
 *   - whatever could plot does, as it always has: an import in the run file,
 *     in a module beside it, `plt` with no import at all
 *   - numpy in a file that no import names (a tester runs it by its path)
 *   - a kernel whose second run is the first to plot, as a notebook's may
 *     be: it plots, and the student's own `Image` is left as it was
 *
 * IMPORTS THE APP'S OWN SOURCE, through the vite dev server (`/src/...`), so
 * it needs the stack up in development, not a built frontend.
 *
 *   node e2e/browser/run-plots.mjs
 */
import { APP, launch, newContext } from "./agent.mjs";
import { check, finish } from "./collab.mjs";

/** Written so that the question does not itself name what it asks about. */
const LOADED = "import sys\nprint('mat' + 'plotlib' in sys.modules)\n";

/** Each case: the files, the runs, and what each prints and draws. */
const CASES = {
  "a program of Python's own modules": {
    files: { "helper.py": "X = 1\n" },
    runs: ["import math, random as r\n# from the list, import nothing\nimport helper\n" + LOADED],
    says: ["False"],
  },
  "io and base64, with no import": {
    files: {},
    runs: ["print(io.StringIO('a').read(), base64.b64encode(b'a').decode())"],
    says: ["a YQ=="],
  },
  "pyplot, imported by the run file": {
    files: {},
    runs: ["import matplotlib.pyplot as plt\nplt.plot([1, 2])\nplt.show()"],
    draws: [1],
  },
  "pyplot, imported by a module beside it": {
    files: { "chart.py": "import matplotlib.pyplot as plt\ndef draw():\n    plt.plot([1, 2])\n    plt.show()\n" },
    runs: ["import chart\nchart.draw()"],
    draws: [1],
  },
  "plt, with no import": { files: {}, runs: ["plt.plot([1, 2])\nplt.show()"], draws: [1] },
  "pandas, which draws without naming it": {
    files: {},
    runs: ["import pandas as pd\npd.Series([1, 2]).plot()\nimport sys\nsys.modules['matplotlib.pyplot'].show()"],
    draws: [1],
  },
  "numpy, in a file run by its path": {
    files: { "student.py": "import numpy\nprint(int(numpy.sum([1, 2])))\n" },
    runs: ["import runpy\nrunpy.run_path('/home/pyodide/student.py')"],
    says: ["3"],
  },
  "a kernel whose second run is the first to plot": {
    files: {},
    // Named so that no word of the first run asks for matplotlib by itself.
    runs: ["globals()['Im' + 'age'] = 5", "import matplotlib.pyplot as plt\nplt.plot([1])\nplt.show()\nprint(Image)"],
    says: ["", "5"],
    draws: [0, 1],
  },
};

const browser = await launch();
try {
  const page = await (await newContext(browser)).newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  const email = `run-plots-${Date.now().toString(36)}@example.edu`;
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
  await page.waitForTimeout(1500);

  const ran = await page.evaluate(async (cases) => {
    const { Kernel } = await import("/src/lib/kernels/python/index.ts");
    const { scratch } = await import("/src/lib/tutor/scratch.ts");
    const one = async ([name, { files, runs }]) => {
      const kernel = new Kernel(Kernel.Environment({ fs: Kernel.ReadWriteFileSystem(scratch(new Map(Object.entries(files)))) }));
      const results = [];
      try {
        for (const code of runs) {
          const outputs = await kernel.run({ code, path: "main.py" }).result;
          results.push({
            says: outputs
              .map((o) => (o.output_type === "stream" ? [o.text].flat().join("") : o.output_type === "error" ? `${o.ename}: ${o.evalue}` : ""))
              .join("")
              .trim(),
            draws: outputs.filter((o) => o.output_type === "display_data").length,
          });
        }
      } finally {
        kernel.dispose();
      }
      return [name, results];
    };
    const results = [];
    for (const entry of Object.entries(cases)) results.push(await one(entry));
    return Object.fromEntries(results);
  }, CASES);

  for (const [name, { runs, says = [], draws = [] }] of Object.entries(CASES))
    runs.forEach((_, i) => {
      const got = ran[name][i];
      const want = { says: says[i] ?? "", draws: draws[i] ?? 0 };
      check(got.says === want.says && got.draws === want.draws, `${name}${runs.length > 1 ? `, run ${i + 1}` : ""}`, JSON.stringify({ got, want }));
    });
  check(errors.length === 0, "no page errors", errors);
} catch (error) {
  check(false, "ran to the end", error?.stack ?? String(error));
} finally {
  await browser.close();
}
process.exit(finish());
