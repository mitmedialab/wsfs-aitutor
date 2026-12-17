/**
 * The tutor's `run_file`, in a real browser, with no model: `tools.ts`'s
 * `runPython` called the way a `run_file` call calls it, over files laid out
 * by `scratch.ts`'s `filesForRun`. See FILESYSTEMS.md.
 *
 *   - the tutor's file imports the student's by name, and its own
 *   - a second run in the same page works (each run has a kernel of its own:
 *     a kept one, refilled, found the last run's files where they were not)
 *   - a file a run writes is gone in the next; the student's data files open
 *   - the tutor's file with the same path as theirs is the one used
 *   - an error is reported, and `__name__` is `__main__`
 *
 * IMPORTS THE APP'S OWN SOURCE, through the vite dev server (`/src/...`), so
 * it needs the stack up in development, not a built frontend.
 *
 *   node e2e/browser/run-file.mjs
 */
import { APP, launch, newContext } from "./agent.mjs";
import { check, finish } from "./collab.mjs";

const browser = await launch();
try {
  const page = await (await newContext(browser)).newPage();
  const email = `run-file-${Date.now().toString(36)}@example.edu`;
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  // Signing in lands on a page that moves on by itself; a navigation in the
  // middle of the runs would take the page they are running in with it.
  await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const runs = async () => page.evaluate(async () => {
    const tools = await import("/src/lib/tutor/tools.ts");
    const { filesForRun } = await import("/src/lib/tutor/scratch.ts");
    const workspace = { assets: { put: async () => "digest" } };
    const student = { "grades.py": "def average(m):\n    return sum(m) / len(m)\n", "data/marks.csv": "2\n4\n" };
    const run = async (file, files, given = student) => {
      const laid = filesForRun({ path: `/tutor/${file}`, file, files, workspace: given });
      const started = performance.now();
      const { printed, error } = await tools.runPython(workspace, files[file], { path: file, files: laid.files });
      return { printed: printed.trim(), error, shadowed: laid.shadowed, ms: Math.round(performance.now() - started) };
    };
    return {
      imports: await run("check.py", { "check.py": "from grades import average\nprint(average([2, 4]))\n" }),
      again: await run("check.py", {
        "check.py": "from grades import average\nprint(average([1, 2]))\nopen('out.txt', 'w').write('x')\n",
      }),
      own: await run("own.py", {
        "own.py": "import os, helpers\nprint(helpers.X, os.path.exists('out.txt'), open('data/marks.csv').read().split())\n",
        "helpers.py": "X = 7\n",
      }),
      shadowed: await run("grades.py", { "grades.py": "print('the tutor\\'s')\n" }),
      raises: await run("boom.py", { "boom.py": "from grades import average\naverage([])\n" }),
      main: await run("main.py", { "main.py": "if __name__ == '__main__':\n    print('as a program')\n" }, {}),
    };
  });
  const ran = await runs().catch(async (error) => {
    if (!/context was destroyed/.test(String(error))) throw error;
    await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
    return runs();
  });

  check(ran.imports.printed === "3.0", "the tutor's file imports the student's", JSON.stringify(ran.imports));
  check(ran.again.printed === "1.5" && !ran.again.error, "and a second run works", JSON.stringify(ran.again));
  check(ran.own.printed === "7 False ['2', '4']", "it imports its own; what a run wrote is gone; their data opens", JSON.stringify(ran.own));
  check(
    ran.shadowed.printed === "the tutor's" && ran.shadowed.shadowed.join() === "grades.py",
    "the tutor's file of the same path as theirs is the one used, and said to be",
    JSON.stringify(ran.shadowed),
  );
  check(/ZeroDivisionError/.test(ran.raises.error ?? ""), "an error is reported", JSON.stringify(ran.raises));
  check(ran.main.printed === "as a program", "__name__ is __main__", JSON.stringify(ran.main));
  console.log(`  runs took ${Object.values(ran).map((one) => one.ms).join(", ")} ms`);
} catch (error) {
  check(false, "the run finished", error?.stack ?? String(error));
} finally {
  await browser.close();
}
process.exit(finish());
