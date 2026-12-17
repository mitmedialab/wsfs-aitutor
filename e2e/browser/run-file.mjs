/**
 * The tutor's `run_file`, in a real browser, with no model: `tools.ts`'s
 * `carryOut` given a `run_file` call as the server sends one
 * (`mounts.FolderWriter.prepare_run`). See FILESYSTEMS.md.
 *
 *   - the tutor's file imports the student's by name, and its own
 *   - a second run in the same page works (each run has a kernel of its own:
 *     a kept one, refilled, found the last run's files where they were not)
 *   - every folder is at its own path (`/course/README.md`), the student's
 *     data files open as in their own runs, and what a run wrote is gone in
 *     the next
 *   - what a run writes in /tutor and /memory comes back to be kept, even in
 *     a folder that was empty; what it changes elsewhere is reported as not kept
 *   - an error is reported, naming files as the tutor knows them, and
 *     `__name__` is `__main__`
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
    const workspace = { assets: { put: async () => "digest" } };
    const student = { "grades.py": "def average(m):\n    return sum(m) / len(m)\n", "data/marks.csv": "2\n4\n" };
    const course = { "README.md": "# Course\nBe kind.\n", "data/scale.csv": "10\n" };
    const run = async (file, tutor, { given = student, memory = {} } = {}) => {
      const started = performance.now();
      const answer = await tools.carryOut(workspace, "run_file", {
        path: `/tutor/${file}`,
        workspace: given,
        folders: { "/course": course, "/activity": {}, "/tutor": tutor, "/memory": memory },
        writable: ["/tutor", "/memory"],
        left_out: [],
      });
      return { ...answer, ms: Math.round(performance.now() - started) };
    };
    const printed = (answer) => (answer.text.match(/^Printed:\n([\s\S]*?)(?:\n(?:Error|It wrote|It deleted|Too large|Figures|No figures)|$)/)?.[1] ?? "").trim();
    const results = {
      imports: await run("check.py", { "check.py": "from grades import average\nprint(average([2, 4]))\n" }),
      again: await run("check.py", {
        "check.py": "from grades import average\nprint(average([1, 2]))\nopen('out.txt', 'w').write('x')\n",
      }),
      folders: await run("look.py", {
        "look.py":
          "import os, helpers\n" +
          "print(helpers.X, os.path.exists('out.txt'), open('data/marks.csv').read().split(),\n" +
          "      open('/course/README.md').read().splitlines()[1], open('/course/data/scale.csv').read().strip(),\n" +
          "      sorted(name for name in os.listdir('/tutor') if name != '__init__.py'), os.path.isdir('/memory'))\n",
        "helpers.py": "X = 7\n",
      }),
      writes: await run(
        "write.py",
        {
          "write.py":
            "open('/tutor/table.csv', 'w').write('n,mean\\n2,1.5\\n')\n" +
            "open('/memory/progress.md', 'w').write('Can do: averages (I saw)\\n')\n" +
            "open('grades.py', 'a').write('# changed\\n')\n" +
            "open('/course/README.md', 'w').write('defaced')\n" +
            "import os; os.remove('/tutor/old.txt')\n" +
            "print('done')\n",
          "old.txt": "x\n",
        },
      ),
      raises: await run("boom.py", { "boom.py": "from grades import average\naverage([])\n" }),
      main: await run("main.py", { "main.py": "if __name__ == '__main__':\n    print('as a program')\n" }, { given: {} }),
    };
    return Object.fromEntries(Object.entries(results).map(([key, answer]) => [key, { ...answer, printed: printed(answer) }]));
  });
  const ran = await runs().catch(async (error) => {
    if (!/context was destroyed/.test(String(error))) throw error;
    await page.waitForLoadState("networkidle", { timeout: 90_000 }).catch(() => {});
    return runs();
  });

  check(ran.imports.printed === "3.0", "the tutor's file imports the student's", JSON.stringify(ran.imports));
  check(ran.again.printed === "1.5" && ran.again.ok, "and a second run works", JSON.stringify(ran.again));
  check(
    ran.folders.printed === "7 False ['2', '4'] Be kind. 10 ['helpers.py', 'look.py'] True",
    "it imports its own; every folder is at its own path; their data opens; what a run wrote is gone",
    JSON.stringify(ran.folders),
  );
  const data = ran.writes.data ?? {};
  check(
    ran.writes.printed === "done" &&
      JSON.stringify(data.written) ===
        JSON.stringify({ "/memory/progress.md": "Can do: averages (I saw)\n", "/tutor/table.csv": "n,mean\n2,1.5\n" }) &&
      JSON.stringify(data.deleted) === JSON.stringify(["/tutor/old.txt"]),
    "what it writes and deletes in /tutor and /memory comes back to be kept, an empty folder included",
    JSON.stringify(ran.writes),
  );
  check(
    JSON.stringify(data.not_kept) === JSON.stringify(["/course/README.md", "grades.py"]) &&
      /It wrote: \/memory\/progress\.md, \/tutor\/table\.csv/.test(ran.writes.text),
    "what it changes elsewhere is reported, to be left alone",
    JSON.stringify(data),
  );
  check(
    /ZeroDivisionError/.test(ran.raises.text) && !ran.raises.ok && !/\/home\/pyodide/.test(ran.raises.text),
    "an error is reported, naming files as the tutor knows them",
    JSON.stringify(ran.raises),
  );
  check(ran.main.printed === "as a program", "__name__ is __main__", JSON.stringify(ran.main));
  console.log(`  runs took ${Object.values(ran).map((one) => one.ms).join(", ")} ms`);
} catch (error) {
  check(false, "the run finished", error?.stack ?? String(error));
} finally {
  await browser.close();
}
process.exit(finish());
