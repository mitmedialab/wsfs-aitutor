/**
 * The tour's world: one course, its teacher, and a lab with a bug in it, made
 * through the same admin routes the admin page calls. Safe to run again:
 * every call here finds what a run before made rather than making a second.
 *
 * Each demo state then adds FRESH PEOPLE (`person`), so a state is always the
 * same however many times it is set up: their work in the lab is new, given
 * the lab's starter files on first open, with an empty history and an empty
 * conversation.
 */
import { as } from "./api.mjs";
import { atRoot, initialize, read, rewrite } from "./wsfs.mjs";

export const ADMIN = "admin@example.edu";
/** Seeded by the development backend (`backend/dev.py`): a platform admin. */

export const COURSE = "Tour: Intro to Python";
export const TEACHER = "tour-teacher@example.edu";

export const LAB = {
  name: "Lab 1: Averages",
  files: {
    "INSTRUCTIONS.md": `# Lab 1: Averages

Finish \`average\` in \`stats.py\`, so that \`main.py\` prints the average score
of every section. Section C has handed nothing in yet: decide what the
average of no scores should be, and say why in a comment.
`,
    "main.py": `from stats import average

scores = {
    "Section A": [88, 92, 79],
    "Section B": [95, 85],
    "Section C": [],  # nobody has handed in yet
}

for section, marks in scores.items():
    print(f"{section}: {average(marks):.1f}")
`,
    "stats.py": `def average(numbers):
    """The mean of a list of numbers."""
    return sum(numbers) / len(numbers)
`,
  },
  /** What the activity's settings name: given to each student once. */
  starterFiles: [
    { path: "/activity/main.py", metadata: "/activity/INSTRUCTIONS.md" },
    { path: "/activity/stats.py" },
  ],
};

/** The course's own files: how its tutor teaches (TUTOR.md, see TUTOR.md). */
export const COURSE_FILES = {
  "TUTOR.md": `# How to tutor in this course

- When a program crashes, ask what the student expected before explaining.
- Give a hint before a fix. Offer a change only when they ask for one.
- Keep notes on how each student is getting on in /tutor/progress.md.
`,
  "README.md": `# Tour: Intro to Python

Labs are released on Mondays. Office hours: Thursdays, 3-5pm, room 4-231.
`,
};

/** The release the lab opens at, as the admin page sends it: a minute ago, so it is open. */
const openNow = () => new Date(Date.now() - 60_000).toISOString().slice(0, 16);

/**
 * Make (or find) the course, its teacher, the lab and their files. Answers
 * the ids every state needs.
 */
export const ensureWorld = async () => {
  const admin = await as(ADMIN);
  const { id: courseId } = await admin.call("POST", "/admin/course/create", { name: COURSE });

  const teacher = await enroll(admin, TEACHER, courseId, "instructor");

  const lab = await admin.call("POST", "/admin/activity/create", {
    course_id: courseId,
    name: LAB.name,
    release_local: openNow(),
    time_zone: "UTC",
  });
  // The lab's own files, then its settings naming which of them are starter files.
  await admin.call("POST", "/admin/fs/starter_files", {
    activity_id: lab.id,
    starter_files: Object.fromEntries(Object.entries(LAB.files).map(([path, content]) => [path, { content }])),
  });
  const config = await admin.call("GET", `/admin/workspace/config?activity_id=${lab.id}`);
  await admin.call("POST", "/admin/workspace/config", {
    activity_id: lab.id,
    config: { ...config, starter_files: LAB.starterFiles },
  });
  // Classmates may join each other's work: a setting only settings.json holds.
  await changeSettings(admin, "activity", `activity=${lab.slug}`, { peer_to_peer: true });

  // The course's files: opened as staff open them, written additively.
  const courseFiles = await admin.call("GET", `/workspace/files?kind=course&course=${courseId}`);
  await admin.call("POST", `/wsfs/workspaces/${courseFiles.raw_workspace_id}/files`, { files: COURSE_FILES });

  return { admin, courseId, teacher, course: { id: courseId, name: COURSE }, lab: { id: lab.id, slug: lab.slug, name: LAB.name } };
};

/**
 * Change an activity's or a course's `settings.json` (FILESYSTEMS.md#settingsjson),
 * as staff saving its form would: one write of the whole file, applied by the
 * app once it is valid (`backend/routes/settings_files.py`). `patch` is the
 * top-level keys to set, or a function from the file's value to the new one.
 * Writes nothing when the file already says it.
 */
export const changeSettings = async (person, kind, which, patch) => {
  const files = await person.call("GET", `/workspace/files?kind=${kind}&${which}`);
  const workspace = files.raw_workspace_id;
  const now = JSON.parse(await read(person, workspace, atRoot(await initialize(person, workspace), "settings.json")));
  const wanted = typeof patch === "function" ? patch(structuredClone(now)) : { ...now, ...patch };
  if (JSON.stringify(wanted) === JSON.stringify(now)) return now;
  await rewrite(person, workspace, "settings.json", () => JSON.stringify(wanted, null, 2) + "\n");
  return wanted;
};

/** Enroll `email` in the course with `role`, making the user if need be. */
export const enroll = async (admin, email, courseId, role) => {
  const { id } = await admin.call("POST", "/admin/user/create", { email });
  await admin.call("POST", "/admin/user/enroll", { user_id: id, course_id: courseId, role });
  return { email, id };
};

/** A short mark, unique to this run, for fresh people's emails. */
export const runMark = () => Date.now().toString(36).slice(-5);

/** A fresh student, enrolled: `ada.k3x9q@example.edu`. */
export const freshStudent = async (world, name, mark = runMark()) =>
  enroll(world.admin, `${name}.${mark}@example.edu`, world.courseId, "student");

/** Print a heading and the links that put you somewhere, one to a line. */
export const say = (what, links) => {
  console.log(`\n${what}\n`);
  for (const [who, link] of links) console.log(`  ${who}:\n    ${link}\n`);
  console.log("Open a link in a private window (or another browser) for each person, so their sign-ins don't replace each other.");
};

// `node tour/lib/world.mjs`: make the world, and say what is in it.
if (import.meta.url === `file://${process.argv[1]}`) {
  const world = await ensureWorld();
  console.log(`The tour's world is ready:
  course   "${COURSE}"  (${world.courseId})
  lab      "${LAB.name}"  /app/?activity=${world.lab.slug}
  teacher  ${TEACHER}  (instructor)
  admin    ${ADMIN}  (platform admin, from the development seed)`);
}
