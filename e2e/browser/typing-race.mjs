/**
 * Types continuously into a file and checks nothing was inserted twice.
 *
 * The bug this guards: a store's settle landing on the server between the
 * write and the client's "stored" note used to carry the room's own change
 * back into a document that had moved on -- text typed earlier reappeared.
 * The delays reorder the requests the way a loaded classroom network does.
 *
 *   SETTLE_DELAY=250 STORED_DELAY=1500 node e2e/browser/typing-race.mjs
 *
 * Expects the dev app on :5173 (`./dev.sh`) and enrols a fresh user.
 */
import { launch, newContext, enter, openFile, editorText, APP } from "./agent.mjs";
import { execSync } from "node:child_process";
const LINES = 24, DELAY = Number(process.env.DELAY ?? 35);
const expected = Array.from({ length: LINES }, (_, i) => `line${String(i).padStart(2, "0")} the quick brown fox ${i}`);
const browser = await launch();
const email = `dup-${Date.now()}@example.edu`;
const context = await newContext(browser);
let p = await context.newPage();
await p.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, { waitUntil: "domcontentloaded", timeout: 90000 });
await p.waitForTimeout(1500); await p.close();
execSync(`./e2e/browser/enroll.sh ${email}`, { stdio: "ignore" });
const SETTLE_DELAY = Number(process.env.SETTLE_DELAY ?? 0), STORED_DELAY = Number(process.env.STORED_DELAY ?? 0);
await context.route(/\/rooms\/[^/]+(\/stored)?$/, async (route) => {
  const stored = route.request().url().endsWith("/stored");
  const wait = stored ? STORED_DELAY : SETTLE_DELAY;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  await route.continue();
});
const page = await enter(context, { email, activity: "week-1-python" });
const t0 = Date.now(); const log = []; let workspaceId, entryId;
page.on("request", (r) => { const u = r.url(); const m = u.match(/workspaces\/([^/]+)\/rooms\/([^/?]+)(\/\w+)?/); if (m && r.method() === "POST") { workspaceId = m[1]; entryId = m[2]; log.push(`${Date.now() - t0}ms -> ${m[3] ?? "/settle"} ${r.postData()?.slice(0, 60) ?? ""}`); }
  if (/\/transactions$/.test(u) && r.method() === "POST") log.push(`${Date.now() - t0}ms -> /transactions ${(r.postData() ?? "").slice(0, 80)}`); });
page.on("response", (r) => { const u = r.url(); if (/\/rooms\/|\/transactions$/.test(u)) r.text().then((b) => log.push(`${Date.now() - t0}ms <- ${u.replace(/.*workspaces\/[^/]+/, "")} ${r.status()} ${b.slice(0, 80)}`)).catch(() => {}); });
await page.waitForTimeout(3000);
await openFile(page, "main.py");
await page.waitForTimeout(4000);
const editor = page.locator(".monaco-editor").last();
await editor.click();
await page.keyboard.press("Control+A"); await page.keyboard.press("Delete");
for (const line of expected) { await page.keyboard.type(line, { delay: DELAY }); await page.keyboard.press("Enter"); }
await page.waitForTimeout(6000);
// what the editor holds now, read through the shared model via the workspace content API
const text = await editorText(page);
const got = text.split("\n").filter((l) => l.length);
const dup = got.filter((l, i) => got.indexOf(l) !== i);
console.log(`typed ${expected.length} lines; file has ${got.length} lines; exact match: ${JSON.stringify(got) === JSON.stringify(expected)}`);
if (dup.length) console.log("duplicated lines:", dup.slice(0, 6));
const bad = got.filter((l) => !expected.includes(l)); if (bad.length) console.log("unexpected lines:", bad.slice(0, 6));
console.log("--- room traffic (first 24):"); log.slice(0, 24).forEach((l) => console.log("  ", l));
await browser.close();
