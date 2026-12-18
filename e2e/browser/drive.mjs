/**
 * Proof that an agent can use this app the way a student does.
 *
 *   node browser/drive.mjs
 *
 * Signs in, opens a file, runs Python in the real in-browser kernel, and asks
 * the tutor a question -- checking each one rather than announcing it. Exits
 * non-zero if any step did not actually happen, so it is usable as a smoke
 * test and not only as a demonstration.
 *
 * Options, all environment:
 *   EMAIL     who to be              (default agent@example.edu)
 *   ACTIVITY  which workspace        (default week-1-python)
 *   FILE      which file to open     (default: first non-dunder .py in the tree)
 *   SHOT      screenshot path        (default e2e/drive.png)
 */
import { launch, newContext, enroll, enter, files, openFile, runCode, ask, editorText } from "./agent.mjs";

const EMAIL = process.env.EMAIL ?? "agent@example.edu";
const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";
const SHOT = process.env.SHOT ?? new URL("../drive.png", import.meta.url).pathname;

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

enroll(EMAIL);
const browser = await launch();
const context = await newContext(browser);

try {
  console.log(`signing in as ${EMAIL} → /app/?activity=${ACTIVITY}`);
  const tab = await enter(context, { email: EMAIL, activity: ACTIVITY });

  const problems = [];
  tab.on("requestfailed", (r) => problems.push(`${r.failure()?.errorText} ${r.url().slice(0, 90)}`));
  const jsdelivr = [];
  tab.on("response", (r) => { if (/jsdelivr/.test(r.url())) jsdelivr.push(r.status()); });

  const tree = await files(tab);
  check("workspace opened", !String(await tab.locator("body").innerText()).includes("Forbidden"),
    `files: ${JSON.stringify(tree)}`);

  // Skipping dunders is not fussiness: a workspace that ran Python before runs
  // stopped writing `__init__.py` may still hold an empty one, which sorts
  // first, so "the first .py" would open a blank file and every check after it
  // would be a lie.
  const FILE = process.env.FILE ?? tree.find((f) => f.endsWith(".py") && !f.startsWith("__"));
  await openFile(tab, FILE);
  check("file opened", await tab.locator(".monaco-editor").first().isVisible(), FILE);

  // 6*7 rather than a constant: a printed 42 cannot be produced by anything
  // other than Python having actually run.
  const mark = `agent-${Date.now().toString(36)}`;
  const out = await runCode(tab, `print("${mark}", 6 * 7)`);
  check("code ran in pyodide", out.includes(`${mark} 42`), out.split("\n").slice(-1)[0]);
  check("pyodide runtime came from the CDN", jsdelivr.length > 0 && jsdelivr.every((s) => s === 200),
    `${jsdelivr.length} requests, all ${[...new Set(jsdelivr)].join("/")}`);

  const reply = await ask(tab, "In one short sentence, what does the print function do?");
  check("tutor answered", reply.length > 15, JSON.stringify(reply.slice(0, 120)));

  await tab.screenshot({ path: SHOT });
  console.log(`\nscreenshot: ${SHOT}`);
  const noise = [...new Set(problems)];
  if (noise.length) {
    console.log(`failed requests: ${noise.length}`);
    noise.slice(0, 6).forEach((n) => console.log(`   ! ${n}`));
  }
} finally {
  await browser.close();
}

const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} checks passed`);
process.exit(bad.length ? 1 : 0);
