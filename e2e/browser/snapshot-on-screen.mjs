/**
 * Runs and questions name the code that was on screen.
 *
 * A run's snapshot says which code ran; a question's is the code the tutor is
 * shown. Both used to name the newest version the server had CONFIRMED, so
 * typing just before Run, or a save still on its way, linked the run to older
 * code and showed the tutor code the student had already changed.
 *
 * Every write's answer is held for HOLD ms, the way a loaded classroom network
 * does, and then:
 *
 *   1. RUN straight after typing: the run is recorded against a snapshot, and
 *      the server rebuilds that snapshot's version of the file as the code
 *      that ran, once the save it names is there. The snapshot doesn't wait
 *      for that.
 *   2. ASK while the save is in transit: the question names a snapshot whose
 *      version of the file is the text on screen. The question is caught on
 *      its way out (no model is called); how long it waited is printed.
 *
 * Checked against the server's own reconstruction, not against what the
 * client sent, so it proves what the tutor would actually be shown.
 *
 *   HOLD=3000 node e2e/browser/snapshot-on-screen.mjs
 *
 * Expects the dev app on :5173 (`./dev.sh`) and enrolls a fresh user.
 */
import { launch, newContext, enroll, enter, openFile, write, APP } from "./agent.mjs";

const HOLD = Number(process.env.HOLD ?? 3000);
const FILE = process.env.FILE ?? "main.py";
const stamp = Date.now().toString(36);

const browser = await launch();
const checks = [];
const check = (ok, what, detail = "") => {
  checks.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${detail ? ` -- ${detail}` : ""}`);
};

try {
  const email = `snap-${stamp}@example.edu`;
  const context = await newContext(browser);
  const first = await context.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await first.waitForTimeout(1500);
  await first.close();
  enroll(email);

  /** What is typed in an open file goes as a "save". */
  const isWrite = ({ op }) => op === "write" || op === "save";
  /** Every transaction, in the order it was put on the wire. */
  const sent = [];
  const t0 = Date.now();
  /** The app's own credential, borrowed to ask the server what it kept. */
  let authorization;
  let workspace;
  await context.route(/\/workspaces\/[^/]+\/transactions$/, async (route) => {
    authorization ??= route.request().headers().authorization;
    workspace ??= route.request().url().match(/\/workspaces\/([^/]+)\//)[1];
    const body = JSON.parse(route.request().postData() ?? "{}");
    sent.push({ at: Date.now() - t0, ...body });
    if (isWrite(body)) await new Promise((wake) => setTimeout(wake, HOLD));
    await route.continue();
  });
  /** Questions, caught on their way out: what they named, and when. */
  const asked = [];
  await context.route(/\/workspaces\/[^/]+\/chat$/, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    asked.push({ at: Date.now() - t0, ...JSON.parse(route.request().postData() ?? "{}") });
    await route.fulfill({ status: 422, contentType: "application/json", body: '{"detail":"caught by the test"}' });
  });

  const page = await enter(context, { email, activity: "week-1-python" });
  await openFile(page, FILE);
  await page.waitForTimeout(3000);

  /** The server's own rebuild of one entry at the versions a snapshot named. */
  const rebuilt = (snapshot) =>
    page.evaluate(
      async ({ api, snapshot, authorization }) => {
        const headers = { authorization };
        const response = await fetch(`${api}/snapshots/${snapshot}`, { headers });
        if (!response.ok) return `(GET ${api}/snapshots/${snapshot}: ${response.status} ${await response.text()})`;
        const taken = await response.json();
        const entries = taken.entries.map((one) => ({ ...one, id: one.entry }));
        const answer = await (
          await fetch(`${api}/reconstruction`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ snapshot, entries }),
          })
        ).json();
        return answer.entries.map((one) => one.content?.content ?? "").join("\n");
      },
      { api: `/backend/wsfs/workspaces/${workspace}`, snapshot, authorization },
    );

  // ── 1. Run straight after typing ─────────────────────────────────────────
  console.log(`\nrun straight after typing (writes answered after ${HOLD} ms)`);
  const ran = `print("ran-${stamp}")`;
  await page.locator(".monaco-editor").first().click();
  await write(page, ran);
  const before = await page.locator('[data-region="execution"]').count();
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await page
    .locator(`[data-region="execution"]:not([data-ok="running"])`)
    .nth(before)
    .waitFor({ state: "attached", timeout: 240_000 });
  const deadline = Date.now() + HOLD + 20_000;
  let executed;
  while (!executed && Date.now() < deadline) {
    executed = sent.find((one) => one.op === "execute");
    if (!executed) await page.waitForTimeout(250);
  }
  check(executed !== undefined, "the run was recorded");
  if (executed) {
    const early = await rebuilt(executed.snapshot);
    check(early === "" || early.includes(`ran-${stamp}`), "until the save it names is there, no other version is shown for it", JSON.stringify(early.slice(0, 60)));
    let text = early;
    for (const end = Date.now() + HOLD + 20_000; !text.includes(`ran-${stamp}`) && Date.now() < end; await page.waitForTimeout(250)) text = await rebuilt(executed.snapshot);
    check(text.includes(`ran-${stamp}`), "its snapshot rebuilds as the code that ran", JSON.stringify(text.slice(0, 60)));
    const snapshot = sent.find((one) => one.transaction === executed.snapshot);
    const write = sent.find((one) => isWrite(one) && one.content?.includes?.(`ran-${stamp}`));
    check(
      write !== undefined && snapshot.entries.some((one) => one.content_version === write.transaction),
      "it names the save of what was typed",
      write === undefined ? "there was none" : `the save went ${write.at - snapshot.at} ms after the snapshot`,
    );
  }

  // ── 2. Ask while the save is in transit ──────────────────────────────────
  console.log(`\nask while the save is in transit (writes answered after ${HOLD} ms)`);
  const typed = `# asked-${stamp}\nprint("asked")`;
  await page.locator(".monaco-editor").first().click();
  await write(page, typed);
  // Past the 500 ms autosave: the write is on the wire, unanswered, and the
  // file is no longer dirty -- the case nothing used to cover.
  await page.waitForTimeout(1200);
  const writesBefore = sent.filter(isWrite).length;
  const panel = page.locator('section[data-region="assistant"]');
  const box = panel.locator("textarea, [contenteditable='true'], input[type='text']").first();
  await box.click();
  await box.fill("what does my code do?");
  const clicked = Date.now() - t0;
  await page.getByRole("button", { name: "Submit" }).click();
  const until = Date.now() + HOLD + 25_000;
  while (asked.length === 0 && Date.now() < until) await page.waitForTimeout(100);
  const question = asked.at(-1);
  check(question !== undefined, "the question went");
  check(
    sent.filter(isWrite).length === writesBefore,
    "nothing was dirty when it was asked (the save was already sent)",
  );
  if (question) {
    console.log(`        it waited ${question.at - clicked} ms for the save to be answered`);
    check(question.workspace_snapshot_id != null, "it named a snapshot");
    if (question.workspace_snapshot_id) {
      const text = await rebuilt(question.workspace_snapshot_id);
      check(text.includes(`asked-${stamp}`), "the tutor would be shown the code on screen", JSON.stringify(text.slice(0, 60)));
    }
  }
} finally {
  await browser.close();
}

const passed = checks.filter(Boolean).length;
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(passed === checks.length ? 0 : 1);
