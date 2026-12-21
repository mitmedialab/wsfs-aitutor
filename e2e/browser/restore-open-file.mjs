/**
 * Restoring an earlier version of a file that is open: what the editor shows.
 *
 *   - the restored text is in the editor at once, without a reload
 *   - and it is what the server has
 *   - typing afterwards goes on from the restored text
 *
 * The tab that restores hears its own write the moment it is queued, before
 * the server has it; a room that asked the server to bring it up to date then
 * was brought nowhere, and showed the old text until the page was reloaded
 * (`Room.CatchUpAfterOwnWrite` in `frontend/src/lib/workspace/room.svelte.ts`).
 * ONE TAB, as a student usually has: a second tab with the file open hears
 * the write once the server has it, asks then, and hides the fault.
 * Most worth running under a collaboration service (`DEV_ID=tour`, or a stack
 * started with COLLABORATION=y-sweet), as production has one.
 *
 *   node e2e/browser/restore-open-file.mjs
 */
import { check, finish, session, until } from "./collab.mjs";

const ORIGINAL = "def average(numbers):\n    return sum(numbers) / len(numbers)\n";
const { browser, pages, create, open, stored, errors } = await session("restore", { tabs: 1 });
const [page] = pages;
const shown = (tab) => tab.locator(".monaco-editor .view-lines").first().innerText();
const normal = (text) => text.replace(/\u00a0/g, " ").trim();
let code = 1;
try {
  check((await create("stats.py", ORIGINAL)) === 200, "a file is made");
  await open(page, "stats.py");
  await until(page, async () => normal(await shown(page)).startsWith("def average"), 30_000);

  // The whole file replaced by mistake, and saved.
  await page.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.keyboard.type("# oops");
  const saved = await until(page, async () => (await stored("stats.py"))?.trim() === "# oops", 30_000);
  check(saved, "the mistake is saved", JSON.stringify(await stored("stats.py")));

  await page.locator('[data-region="history-offer"]').first().click();
  const restore = page.locator('[data-region="restore"]');
  await restore.nth(1).waitFor({ timeout: 30_000 });
  await restore.last().click();
  await page.locator('[data-region="restore"]').first().waitFor({ state: "detached", timeout: 30_000 });

  const here = await until(page, async () => normal(await shown(page)).startsWith("def average"), 10_000);
  check(here, "the tab that restored shows the restored text, without a reload", JSON.stringify(await shown(page)));
  check((await stored("stats.py")) === ORIGINAL, "and it is what the server has", JSON.stringify(await stored("stats.py")));

  // Typing goes on from the restored text, not from what the editor showed before.
  await page.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# kept\n");
  const after = await until(page, async () => (await stored("stats.py"))?.includes("# kept"), 30_000);
  const text = await stored("stats.py");
  check(after && text.startsWith("def average") && !text.includes("oops"), "typing afterwards goes on from it", JSON.stringify(text));
  check(errors.length === 0, "no errors in the pages", errors.join("; "));
  code = finish();
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
}
process.exit(code);
