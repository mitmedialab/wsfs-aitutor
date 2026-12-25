/**
 * Every save is a version. A student breaks a file, opens its history, looks
 * at an earlier version, and puts it back. History is the workspace's
 * append-only log (`backend/wsfs`), read through
 * `GET /wsfs/workspaces/{id}/entries/{entry}/history`; a restore is one more
 * write, so it is in the history too.
 *
 *   node tour/record/student-restores-a-version.mjs
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const dot = await freshStudent(world, "dot");

const stage = await Stage.open("student-restores-a-version");
try {
  const me = await stage.person("dot", signInLink(dot.email, `/app/?activity=${world.lab.slug}`), { waitFor: treeShown });
  const page = me.page;
  await me.click(treeItem(page, "stats.py"), { after: 1000 });
  await me.caption("<b>Dot</b> opens stats.py and deletes its body by mistake", 1200);
  const editor = page.locator(".monaco-editor .view-lines").first();
  await me.click(editor, { after: 300 });
  await page.keyboard.press("Control+A");
  await me.pause(500);
  await page.keyboard.press("Delete");
  await me.type("# oops", 70);
  // Saved: the status in the file's bar says so once the server has it.
  await page.waitForFunction(() => /Saved|Synced/.test(document.body.innerText), undefined, { timeout: 30_000 }).catch(() => {});
  await me.pause(1500);

  await me.caption("Every save was a version. The file's bar offers its history", 1400);
  await me.click(page.locator('[data-region="history-offer"]').first(), { after: 1200 });
  const rows = page.locator('[data-region="version"]');
  await rows.first().waitFor({ timeout: 30_000 });
  await me.caption("Newest first, each with who saved it and how much it added or took away", 2400);
  await me.click(rows.last(), { after: 1200 });
  await me.caption("Picking a version shows it without changing anything: here, the lab as it started", 2800);
  await me.click(page.locator('[data-region="mode-compare"]'), { after: 1500 });
  await me.caption("<b>Compare</b> puts it beside the file now, or beside any other version", 2800);
  await me.click(page.locator('[data-region="restore"]'), { after: 1500 });
  await me.caption("<b>Restore</b> writes it back as a new version, so even the restore can be undone", 3000);
  await me.caption(null, 400);
} finally {
  await stage.close();
}
