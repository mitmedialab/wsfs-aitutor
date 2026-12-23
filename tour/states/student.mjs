/**
 * A new student, just enrolled, opening the lab for the first time.
 *
 * What you can try: run main.py (it crashes on Section C), ask the tutor
 * "Why does my program crash?", then "Can you fix it?", and Apply. Recorded
 * as `student-runs-code` and `student-asks-the-tutor`.
 *
 *   tour/demo.sh state student
 */
import { signInLink } from "../lib/api.mjs";
import { ensureWorld, freshStudent, say } from "../lib/world.mjs";

const world = await ensureWorld();
const student = await freshStudent(world, "you");
say(`${student.email}, a student in the tour's course, with the lab's starter files:`, [
  ["the student, in the lab", signInLink(student.email, `/app/?activity=${world.lab.slug}`)],
]);
