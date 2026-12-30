/**
 * Two people in one workspace. A student runs the lab, asks the tutor to keep
 * notes on how they are doing (the tutor writes /tutor/progress.md, a file of
 * its own), and shares the workspace. Their teacher follows the link, sees
 * the same files, and asks the tutor how the student is getting on: the
 * tutor, asked by staff, reads its notes and the student's last run.
 *
 * Both pages are recorded at once; `tour/build` shows them side by side.
 *
 *   node tour/record/teacher-joins-a-student.mjs
 */
import { signInLink } from "../lib/api.mjs";
import { TEACHER, ensureWorld, freshStudent } from "../lib/world.mjs";
import { Stage, askTutor, runFile, treeItem, treeShown } from "./stage.mjs";

const world = await ensureWorld();
const cal = await freshStudent(world, "cal");

const stage = await Stage.open("teacher-joins-a-student");
try {
  // Both pages from the start, so the two videos keep time with each other.
  const student = await stage.person("student", signInLink(cal.email, `/app/?activity=${world.lab.slug}`), { waitFor: treeShown });
  const teacher = await stage.person("teacher", signInLink(TEACHER, "/app/"));
  await teacher.caption("<b>The teacher</b>, on their courses page, waiting for a link", 0);

  await student.caption("<b>Cal</b>, a student, runs the lab", 0);
  await student.click(treeItem(student.page, "main.py"), { after: 600 });
  await runFile(student);
  await student.pause(800);
  await student.caption("Cal asks the tutor to keep notes", 0);
  await askTutor(student, "Keep track of how I'm doing");
  await student.caption("The tutor wrote <b>/tutor/progress.md</b>: its own file, which Cal can read but not change", 2800);

  await student.caption("Cal shares the workspace", 0);
  await student.click(student.page.getByRole("button", { name: "Share this workspace" }), { after: 800 });
  const link = await student.page.locator("[data-region=share-link] input").inputValue();
  await student.point(student.page.locator("[data-region=share-link] input"));
  await student.caption("The link carries whose workspace it is; this lab lets classmates and staff join", 2600);
  await student.page.keyboard.press("Escape");

  await teacher.caption("The teacher opens Cal's link", 0);
  await teacher.page.goto(signInLink(TEACHER, new URL(link).pathname + new URL(link).search), { waitUntil: "domcontentloaded" });
  await treeShown(teacher.page);
  await teacher.click(treeItem(teacher.page, "main.py"), { after: 800 });
  await teacher.caption("Same workspace, same files. Cal's runs are on the server, where the tutor can read them", 2000);
  await student.caption("The teacher has joined", 0);

  await teacher.caption("The teacher asks the tutor", 0);
  await askTutor(teacher, "How is this student getting on?");
  await teacher.caption("Asked by <b>staff</b>, the tutor reads its notes and Cal's last run, and answers for a teacher", 3600);
  await student.caption(null, 0);
  await teacher.caption(null, 400);
} finally {
  await stage.close();
}
