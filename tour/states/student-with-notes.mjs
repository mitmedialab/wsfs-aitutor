/**
 * A student who has run the lab and asked the tutor to keep notes, and their teacher in the same workspace.
 *
 * Made by driving a headless browser through what the student would do, so
 * the run and the tutor's /tutor/progress.md are real. Then open the teacher's
 * link and ask the tutor "How is this student getting on?". Recorded as
 * `teacher-joins-a-student`.
 *
 *   tour/demo.sh state student-with-notes
 */
import { signInLink } from "../lib/api.mjs";
import { TEACHER, ensureWorld, freshStudent, say } from "../lib/world.mjs";
import { Stage, askTutor, runFile, treeItem, treeShown } from "../record/stage.mjs";

const world = await ensureWorld();
const student = await freshStudent(world, "you");
const stage = await Stage.open("state");
try {
  const me = await stage.person("student", signInLink(student.email, `/app/?activity=${world.lab.slug}`), {
    record: false,
    waitFor: treeShown,
  });
  // Nobody watches this pointer, so it jumps rather than glides (it must
  // still move: a click lands where the pointer is).
  const move = me.page.mouse.move.bind(me.page.mouse);
  me.page.mouse.move = (x, y) => move(x, y);
  await me.page.waitForTimeout(500);
  await treeItem(me.page, "main.py").click();
  await runFile(me);
  await askTutor(me, "Keep track of how I'm doing");
} finally {
  await stage.close();
}
const theirs = `/app/?activity=${world.lab.slug}&user=${student.id}`;
say(`${student.email} ran the lab (it crashed) and the tutor wrote /tutor/progress.md:`, [
  ["the student", signInLink(student.email, `/app/?activity=${world.lab.slug}`)],
  ["their teacher, in the student's workspace", signInLink(TEACHER, theirs)],
]);
