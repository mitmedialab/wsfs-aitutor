/**
 * A student opens the lab by its link, reads the instructions above main.py,
 * and runs it: Python in the browser, and a crash for Section C.
 *
 *   node tour/record/student-runs-code.mjs   ->  tour/videos/student-runs-code.webm
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, synced, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const ada = await freshStudent(world, "ada");

const stage = await Stage.open("student-runs-code");
try {
  const me = await stage.person("ada", signInLink(ada.email, `/app/?activity=${world.lab.slug}`), {
    waitFor: treeShown,
  });
  const page = me.page;
  await me.caption(`<b>Ada</b>, a student, opens the lab's link: <b>/app/?activity=${world.lab.slug}</b>`, 2600);
  await me.caption("Her own workspace is made the first time she opens it, holding the lab's <b>starter files</b>", 2600);

  await me.click(treeItem(page, "main.py"));
  await page.locator('[data-region="problem-header"]').first().waitFor({ timeout: 30_000 }).catch(() => {});
  await me.point(page.locator('[data-region="problem-header"]').first()).catch(() => {});
  await me.caption("The lab's settings show <b>INSTRUCTIONS.md</b> above main.py", 2800);

  await me.click(treeItem(page, "stats.py"), { after: 900 });
  await me.caption("<b>stats.py</b> is the helper she has to finish", 2400);
  await me.click(treeItem(page, "main.py"), { after: 700 });

  await me.caption("<b>Run</b> executes Python right in her browser (Pyodide): no server runs her code", 2400);
  await synced(page);
  await me.click(page.getByRole("button", { name: "Run", exact: true }).first());
  await page
    .locator('[data-region="execution"]:not([data-ok="running"])')
    .last()
    .waitFor({ timeout: 240_000 });
  // The panel shows the end of what was printed: scroll up to its start, and back down.
  await me.point(page.locator('[data-region="outputs"]').first(), { dy: -20 });
  await page.mouse.wheel(0, -2000);
  await me.caption("Sections A and B print their averages", 2600);
  await page.mouse.wheel(0, 2000);
  await me.caption("Then a <b>ZeroDivisionError</b>: Section C has no scores yet", 3400);
  await me.caption("The run and its output are recorded on the server, so the tutor can read them later", 3000);
  await me.caption(null, 600);
} finally {
  await stage.close();
}
