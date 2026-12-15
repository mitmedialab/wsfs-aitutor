/**
 * Does a save that failed land by itself once the network is back?
 *
 * The production dump shows questions whose attached file had a backlog of
 * saves (median 11) that drained in clumps, tens of seconds apart, while the
 * question itself went straight through. This reproduces the suspected cause:
 * saves fail for OUTAGE ms (as a shed or dropped request does) while the
 * student types and then stops, the network comes back, and nobody types.
 *
 *   1. type, then stop; every save in the outage fails
 *   2. wait WAIT ms after the network is back, without typing
 *   3. ask the server what the file holds
 *   4. type one character, and ask again
 *
 * If saves recover on their own, step 3 already has the text. If they only
 * move when something else kicks them, step 3 is stale and step 4 is not.
 *
 *   OUTAGE=10000 WAIT=20000 node e2e/browser/stalled-saves.mjs
 */
import { launch, newContext, enter, openFile, write, APP } from "./agent.mjs";
import { execSync } from "node:child_process";

const OUTAGE = Number(process.env.OUTAGE ?? 10_000);
const WAIT = Number(process.env.WAIT ?? 20_000);
const FILE = process.env.FILE ?? "demo.py";
const stamp = Date.now().toString(36);

const browser = await launch();
try {
  const email = `stall-${stamp}@example.edu`;
  const context = await newContext(browser);
  const first = await context.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await first.waitForTimeout(1500);
  await first.close();
  execSync(`./e2e/browser/enroll.sh ${email}`, { stdio: "ignore" });

  let failing = false;
  let authorization;
  let workspace;
  const log = [];
  const t0 = Date.now();
  const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  await context.route(/\/workspaces\/[^/]+\/(transactions|initialize)$/, async (route) => {
    const url = route.request().url();
    authorization ??= route.request().headers().authorization;
    workspace ??= url.match(/\/workspaces\/([^/]+)\//)[1];
    const kind = url.endsWith("/initialize") ? "initialize" : JSON.parse(route.request().postData() ?? "{}").op;
    if (failing && kind === "write") {
      log.push(`${at()} ${kind} -> dropped`);
      return route.abort("failed");
    }
    log.push(`${at()} ${kind}`);
    return route.continue();
  });

  const page = await enter(context, { email, activity: "week-1-python" });
  await openFile(page, FILE);
  await page.waitForTimeout(3000);

  const onServer = () =>
    page.evaluate(
      async ({ url, authorization }) => {
        const tree = await (
          await fetch(`${url}/initialize`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ outbox: [] }),
          })
        ).json();
        const entry = tree.entries.find((one) => one.name === "demo.py");
        const held = await (await fetch(`${url}/entries/${entry.id}/content`, { headers: { authorization } })).json();
        return held.content ?? "";
      },
      { url: `/backend/wsfs/workspaces/${workspace}`, authorization },
    );

  console.log(`saves fail for ${OUTAGE / 1000}s while typing, then the network is back`);
  failing = true;
  const started = Date.now();
  await page.locator(".monaco-editor").first().click();
  await write(page, `# typed-during-outage-${stamp}`);
  await page.waitForTimeout(Math.max(0, OUTAGE - (Date.now() - started)));
  failing = false;
  log.push(`${at()} --- network back ---`);

  await page.waitForTimeout(WAIT);
  const afterWaiting = await onServer();
  const landedAlone = afterWaiting.includes(`typed-during-outage-${stamp}`);
  console.log(`  ${landedAlone ? "ok  " : "STUCK"}  ${WAIT / 1000}s after the network is back, without typing: ${landedAlone ? "the server has it" : "the server does not have it"}`);

  await page.keyboard.press("End");
  await page.keyboard.insertText(" ");
  await page.waitForTimeout(3000);
  const afterKick = await onServer();
  const landedAfterKick = afterKick.includes(`typed-during-outage-${stamp}`);
  console.log(`  ${landedAfterKick ? "ok  " : "STUCK"}  3s after typing one more character: ${landedAfterKick ? "the server has it" : "still not"}`);

  console.log("--- saves and reconnects:");
  for (const line of log) console.log("   ", line);
  process.exitCode = landedAlone ? 0 : 1;
} finally {
  await browser.close();
}
