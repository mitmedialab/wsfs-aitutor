/**
 * The course's instructor, on the admin page and in the lab.
 *
 * What you can try: Activity settings and files (the lab's settings.json as
 * a form), Course settings and files (TUTOR.md), New activity. Recorded as
 * `teacher-shapes-the-activity`.
 *
 *   tour/demo.sh state teacher
 */
import { signInLink } from "../lib/api.mjs";
import { TEACHER, ensureWorld, say } from "../lib/world.mjs";

const world = await ensureWorld();
say(`${TEACHER}, the instructor of "${world.course.name}":`, [
  ["the lab's settings and files", signInLink(TEACHER, "/admin?panel=ActivityFiles")],
  ["the course's settings and TUTOR.md", signInLink(TEACHER, "/admin?panel=CourseFiles")],
  ["the lab, as its teacher", signInLink(TEACHER, `/app/?activity=${world.lab.slug}`)],
]);
