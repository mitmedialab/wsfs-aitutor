/**
 * A whiteboard is a document like any other: a student works some steps on
 * one, the tutor reads it with the question, and offers a note through the
 * same `edit_document` that changes a deck of cards. The words come from the
 * stand-in (tour/stand-in-model/script.json); the board, the checker's marks,
 * the card and what Apply does are the app's.
 *
 *   node tour/record/student-works-on-a-board.mjs
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, askTutor, synced, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const dev = await freshStudent(world, "dev");

const stage = await Stage.open("student-works-on-a-board");
try {
  const me = await stage.person("dev", signInLink(dev.email, `/app/?activity=${world.lab.slug}`), { waitFor: treeShown });
  const page = me.page;
  const panel = page.locator('section[data-region="assistant"]');
  const steps = page.locator('[data-region="steps"]').first();
  const line = (n) => page.locator('[data-region="step-latex"]').nth(n);

  await me.caption("<b>Dev</b> makes a whiteboard: a file whose name ends in .board", 600);
  await me.click(page.getByRole("button", { name: "New file" }).first(), { after: 700 });
  await me.type("algebra.board");
  await page.keyboard.press("Enter");
  await treeItem(page, "algebra.board").waitFor({ timeout: 30_000 });
  await me.pause(800);
  if (!(await page.locator('[data-region="board"]').first().isVisible())) await me.click(treeItem(page, "algebra.board"));
  await page.locator('[data-region="board"] .tl-canvas').first().waitFor({ timeout: 60_000 });
  await synced(page);

  await me.click(page.locator('[data-testid="board-add-steps"]'), { after: 800 });
  await me.click(line(0), { after: 300 });
  for (const [n, latex] of ["2x + 3 = 7", "2x = 4", "x = 3"].entries()) {
    if (n > 0) await page.keyboard.press("Enter");
    await me.type(latex, 70);
  }
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await me.point(steps);
  await me.caption("The board checks each line of worked steps against the one before. The third is marked wrong", 3400);
  await me.caption(null, 0);

  await askTutor(me, "Where did I go wrong in my steps?");
  await me.point(panel.locator('[data-region="sent-files"] [data-path="algebra.board"]').last());
  await me.caption("The board went <b>with</b> the question, as a list of its items. So the tutor answered without reading anything", 4000);
  await me.caption(null, 0);

  await askTutor(me, "Put a note next to my steps to check line 3");
  const card = panel.locator('[data-region="tool-proposal"][data-tool="edit_document"]').last();
  await me.point(card);
  await me.caption("<b>edit_document</b>, the tool that changes any document, offers one new item. The board is as it was", 3800);
  await me.click(card.locator('[data-region="proposal-apply"]'), { after: 1500 });
  await me.caption("Applied: beside the steps, and one Ctrl-Z to take back", 2800);

  const at = await me.point(steps);
  await page.mouse.dblclick(at.x, at.y);
  await me.pause(500);
  await me.click(line(2), { after: 300 });
  await page.keyboard.press("End");
  await page.keyboard.press("Backspace");
  await me.type("2", 90);
  await page.keyboard.press("Escape");
  await me.caption("Dev puts the line right, and the checker agrees", 3000);
  await me.caption(null, 500);
} finally {
  await stage.close();
}
