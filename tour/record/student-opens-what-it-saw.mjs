/**
 * What went with a question before the tutor said a word, and what the tutor
 * then read for itself, each opened to exactly what it was given. The words
 * and the decider's guesses are the stand-in's (tour/stand-in-model); the
 * prefill, its reads and what the panel shows are the app's.
 *
 *   node tour/record/student-opens-what-it-saw.mjs
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, askTutor, runFile, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const cleo = await freshStudent(world, "cleo");

const stage = await Stage.open("student-opens-what-it-saw");
try {
  const me = await stage.person("cleo", signInLink(cleo.email, `/app/?activity=${world.lab.slug}`), { waitFor: treeShown });
  const page = me.page;
  const panel = page.locator('section[data-region="assistant"]');
  await me.click(treeItem(page, "main.py"), { after: 800 });
  await runFile(me);
  await me.pause(800);
  await me.point(panel.locator('[data-region="files-on-screen"] [data-path]').first());
  await me.caption("Beside the question box: what the tutor will be told is on <b>Cleo</b>'s screen", 3000);
  await me.caption(null, 0);
  await askTutor(me, "Why does my program crash?");

  const sent = panel.locator('[data-region="sent-files"] [data-path="main.py"]').first();
  await me.point(sent);
  await me.caption("Under the question: what went with it. The icons say main.py's <b>text</b>, and what its <b>run printed</b>", 3600);
  await me.click(sent, { after: 1500 });
  const reading = page.locator('[data-region="sent-reading"]');
  await me.caption("The text went by <b>the rule</b>: it is on screen, and small", 3200);
  const run = reading.locator('[data-read="run"]');
  await run.scrollIntoViewIfNeeded();
  await me.point(run);
  await me.caption("The run's output was <b>the decider</b>'s guess: a fast model asked what this question will need", 3800);
  await page.keyboard.press("Escape");
  await me.pause(500);

  const read = panel.locator("summary", { hasText: "stats.py" }).first();
  await me.click(read, { after: 1500 });
  await me.caption("So the tutor had one thing left to read, <b>stats.py</b>. It opens to what the tutor saw, too", 3800);
  await me.caption(null, 500);
} finally {
  await stage.close();
}
