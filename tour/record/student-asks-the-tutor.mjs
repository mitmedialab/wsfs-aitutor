/**
 * A student asks the tutor why their program crashes, then asks it to fix
 * it, and applies the change it offers. The words come from the stand-in
 * model (tour/stand-in-model/script.json); the route, the tool loop, the
 * server tools and the browser tools are the app's.
 *
 *   node tour/record/student-asks-the-tutor.mjs
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, askTutor, runFile, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const bea = await freshStudent(world, "bea");

const stage = await Stage.open("student-asks-the-tutor");
try {
  const me = await stage.person("bea", signInLink(bea.email, `/app/?activity=${world.lab.slug}`), { waitFor: treeShown });
  const page = me.page;
  await me.click(treeItem(page, "main.py"), { after: 800 });
  await me.caption("<b>Bea</b> has run the lab and it crashed", 0);
  await runFile(me);
  await me.pause(1200);

  await me.caption("She asks the tutor. The question carries what is on her screen: the file, the lines in view, her runs", 2400);
  await askTutor(me, "Why does my program crash?");
  await me.caption("The tutor called <b>read_run_output</b> and <b>read_file</b> on the server, then <b>show_lines</b> in her browser", 3400);
  await me.point(page.locator('section[data-region="assistant"]'), { dy: -100 });
  await me.caption("It answers with a hint and a question, as the course's <b>TUTOR.md</b> asks", 3200);

  await me.caption("She asks for the fix", 1200);
  await askTutor(me, "Can you fix it?");
  const apply = page.getByRole("button", { name: "Apply" }).last();
  await me.point(apply);
  await me.caption("<b>propose_edit</b> drew a card: nothing changes until she presses <b>Apply</b>", 3000);
  await me.click(apply, { after: 1200 });
  await me.click(treeItem(page, "stats.py"), { after: 1000 });
  await me.caption("Applied: stats.py now guards the empty list. One Ctrl-Z would take it back", 3000);
  await me.click(treeItem(page, "main.py"), { after: 600 });
  await runFile(me);
  await me.caption("And the lab runs to the end", 2600);
  await me.caption(null, 500);
} finally {
  await stage.close();
}
