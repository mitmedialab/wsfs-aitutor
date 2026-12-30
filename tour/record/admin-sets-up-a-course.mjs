/**
 * The platform admin makes a course, enrolls its people, and gives it an
 * activity, through the admin page's panels (`frontend/src/routes/(admin)/admin`).
 * Each panel is one form and one button (`Executor.svelte`); what the button
 * got back is listed down the right (the page's history), as JSON.
 *
 *   node tour/record/admin-sets-up-a-course.mjs
 */
import { APP, signInLink } from "../lib/api.mjs";
import { ADMIN, runMark } from "../lib/world.mjs";
import { Stage } from "./stage.mjs";

const mark = runMark();
const course = `Tour: Week 2 (${mark})`;
const people = [`dee.${mark}@example.edu`, `eli.${mark}@example.edu`, `fay.${mark}@example.edu`];

const ACTION = '[data-region="panel-action"]';

const stage = await Stage.open("admin-sets-up-a-course");
try {
  const me = await stage.person("admin", signInLink(ADMIN, "/admin"));
  const page = me.page;
  await page.locator("[data-panel]").first().waitFor({ timeout: 90_000 });
  await me.caption("The <b>platform admin</b> opens <b>/admin</b>: a panel for each thing there is to do", 2600);

  /** Open a panel from the list down the side, and wait for its form. */
  const panel = async (name, words) => {
    await me.click(page.locator(`[data-panel="${name}"]`), { after: 600 });
    await page.locator(ACTION).waitFor({ timeout: 30_000 });
    if (words) await me.caption(words, 2200);
  };
  /** Press the panel's button and wait for what came back to be listed. */
  const execute = async (done) => {
    await me.click(page.locator(ACTION), { after: 200 });
    await page.waitForFunction(
      (title) => [...document.querySelectorAll("#jsontree h2")].some((h) => h.textContent?.trim().startsWith(title)),
      done,
      { timeout: 60_000 },
    );
    await me.pause(1400);
  };
  /** Choose `label` in one of the searchable pickers (`SearchSelect.svelte`). */
  const choose = async (picker, label) => {
    await me.click(picker, { after: 300 });
    await me.type(label.slice(0, 10), 40);
    await me.click(page.getByRole("listbox").getByRole("option", { name: label, exact: true }), { after: 400 });
  };

  await panel("CreateCourse", "<b>New course</b>: a name is all it takes");
  await me.click(page.getByRole("textbox", { name: "Name", exact: true }), { after: 200 });
  await me.type(course);
  await execute(`Create Course -- ${course}`);
  await me.caption("The answer is listed on the right: the course's id, encoded (see <b>Encode or decode an id</b>)", 2600);

  await panel("BatchCreateEnrollUsers", "<b>Add people to a course</b>: emails, one to a line, all with one role");
  await choose(page.getByRole("combobox", { name: "Course", exact: true }), course);
  await me.click(page.getByLabel("Role in the course"), { after: 200 });
  await page.getByLabel("Role in the course").selectOption("student");
  await me.click(page.getByPlaceholder("Emails, one to a line"), { after: 200 });
  await me.type(people.join("\n"), 20);
  await execute(`Done -- ${people.length}/${people.length} enrolled`);
  await me.caption("Each made if they were new, and enrolled: running it twice changes nothing", 2600);

  await panel("CreateActivity", "<b>New activity</b>: a name, and when it opens to students");
  await choose(page.getByRole("combobox", { name: "Course", exact: true }), course);
  await me.click(page.getByRole("textbox", { name: "Name", exact: true }), { after: 200 });
  await me.type("Lab 1: Averages");
  await execute("Create Activity -- Lab 1: Averages");
  await me.caption("The rest of an activity (its link, starter files, tutor) is its <b>settings.json</b>: see the teacher's video", 3200);
  await me.caption(null, 400);
} finally {
  await stage.close();
}
console.log(`made ${course}, with ${people.join(", ")}; sign in as one at ${APP}/backend/dev/session?email=${encodeURIComponent(people[0])}`);
