/**
 * The teacher opens the lab's own files from the admin page: its
 * settings.json, drawn as a form from the JSON Schema the server publishes
 * (`backend/routes/settings_files.py`), changes what the tutor's chat is
 * called, and watches the server take it into effect. Then the course's
 * TUTOR.md: how the tutor teaches in every activity of the course.
 *
 *   node tour/record/teacher-shapes-the-activity.mjs
 *
 * Puts the chat's title back as it was at the end, so it can be recorded again.
 */
import { as, signInLink } from "../lib/api.mjs";
import { TEACHER, changeSettings, ensureWorld } from "../lib/world.mjs";
import { Stage } from "./stage.mjs";

const world = await ensureWorld();
const TITLE = "Ask the Lab 1 tutor";
const teacher = await as(TEACHER);
/** The chat's title as the world has it: none. */
const untitle = () =>
  changeSettings(teacher, "activity", `activity=${world.lab.id}`, (now) => {
    if (now.tutor) delete now.tutor.chat_title;
    return now;
  });
await untitle();

const stage = await Stage.open("teacher-shapes-the-activity");
try {
  const me = await stage.person("teacher", signInLink(TEACHER, "/admin?panel=ActivityFiles"));
  const page = me.page;
  const pick = async (name, label) => {
    await me.click(page.getByRole("combobox", { name, exact: true }), { after: 300 });
    await me.click(page.getByRole("listbox").getByRole("option", { name: label, exact: true }), { after: 500 });
  };
  await page.getByRole("combobox", { name: "Course", exact: true }).waitFor({ timeout: 90_000 });
  await me.caption("The <b>teacher</b> opens <b>Activity settings and files</b>. They see only the panels for courses they staff", 2600);
  await pick("Course", world.course.name);
  await pick("Activity", world.lab.name);

  const frame = page.frameLocator('[data-region="files-frame"]');
  const standing = frame.locator('[data-region="settings-standing"]');
  await standing.waitFor({ timeout: 90_000 });
  await me.caption("The lab's own files, in the same workspace view students get. <b>settings.json</b> opens as a form", 2800);
  await me.point(standing);
  await me.caption("Its top says where the file stands: in effect since when, saved by whom", 2600);

  // An optional setting not yet set is a button that adds it.
  const optIn = frame.locator('[data-path="tutor.chat_title"] [data-action="opt-in"]');
  await optIn.scrollIntoViewIfNeeded();
  await me.caption("Further down: how the tutor behaves here. A setting not yet set is a <b>+</b> that adds it", 2200);
  await me.click(optIn, { after: 400 });
  const title = frame.locator('[data-path="tutor.chat_title"] input').first();
  await title.waitFor({ timeout: 10_000 });
  await me.caption("The teacher names the chat", 1200);
  await me.click(title, { after: 200 });
  await me.type(TITLE, 110);
  await me.caption("Students' chat panel will be titled <b>" + TITLE + "</b>", 2400);
  await me.point(standing, { steps: 20 });
  await standing.scrollIntoViewIfNeeded();
  await page.waitForFunction(
    () => {
      const frame = document.querySelector('[data-region="files-frame"]');
      const text = frame?.contentDocument?.querySelector('[data-region="settings-standing"]')?.textContent ?? "";
      return /In effect/.test(text) && /tour-teacher/.test(text);
    },
    undefined,
    { timeout: 60_000 },
  );
  await me.caption("Typing is saved as it goes; the server checks each version and says when it is <b>in effect</b>", 3200);

  await me.caption(null, 0);
  await me.click(page.locator('[data-panel="CourseFiles"]'), { after: 600 });
  await pick("Course", world.course.name);
  const tutorMd = page.frameLocator('[data-region="files-frame"]').getByRole("treeitem", { name: "TUTOR.md", exact: true });
  await tutorMd.waitFor({ timeout: 90_000 });
  await me.caption("<b>Course settings and files</b>: the course's <b>TUTOR.md</b> says how its tutor teaches, in every activity", 2400);
  await me.click(tutorMd, { after: 1500 });
  await me.caption("Plain Markdown. The server reads it into the tutor's instructions on every question", 3000);
  await me.caption(null, 400);
} finally {
  await stage.close();
  await untitle();
}
