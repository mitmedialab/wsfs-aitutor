/**
 * A role belongs to a course. Two new courses, A and B, and real browsers for
 * the people in them:
 *
 *   - the platform admin makes both courses and enrols everybody, through the
 *     admin page's own panels (CreateCourse, BatchCreateEnrollUsers);
 *   - an instructor of A, who is a STUDENT in B, gets A's course and activity
 *     panels and none of the platform's; their course picker lists A alone;
 *     they can make an activity in A and are refused one in B; naming a
 *     platform panel in the address shows nothing;
 *   - an activity released next week is open to that instructor and waits for
 *     A's students;
 *   - a student of A shares a workspace in an activity that is NOT
 *     peer-to-peer: the instructor follows the link and gets in, a classmate
 *     following the same link is turned away;
 *   - and the student gets no admin page at all;
 *   - somebody on the staff of both courses (instructor of A, assistant of
 *     B) has both in their course picker;
 *   - the instructor of A, opening the workspace page without an activity,
 *     is shown both their courses, with their role in each, a way to manage
 *     A only, and B's activity to open as a student.
 *
 * Needs `./dev.sh` running with the development seed (`backend/dev.py`), whose
 * admin@example.edu is a platform admin. Everybody else is made here, under
 * this run's own names, so it can run again on the same database.
 *
 *   node e2e/browser/course-roles.mjs
 *   SHOTS=/some/dir node e2e/browser/course-roles.mjs   # and keep screenshots
 */
import { launch, signIn, openWorkspace, treeShown } from "./lib.mjs";
import { APP, recording } from "./agent.mjs";

const RUN = process.env.RUN ?? Date.now().toString(36);
const ADMIN = process.env.ADMIN ?? "admin@example.edu";
const SHOTS = process.env.SHOTS;

const A = `Roles A ${RUN}`;
const B = `Roles B ${RUN}`;
const INSTRUCTOR = `instructor-${RUN}@example.edu`;
const STUDENT = `student-${RUN}@example.edu`;
const CLASSMATE = `classmate-${RUN}@example.edu`;
const BOTH = `staff-of-both-${RUN}@example.edu`;

/** What only a platform admin is offered (`frontend/.../admin/offered.ts`). */
const PLATFORM_ONLY = ["AgentTokens", "BatchCreateEnrollUsers", "CreateCourse", "CreateUser", "EncodeDecode", "EnrollUser", "LtiSetup"];

const failures = [];
const check = (ok, what, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : ` -- ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(what);
};

const shot = async (page, name) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/course-roles-${name}.png`, fullPage: true });
};

/**
 * Call the API as whoever this page is signed in as -- the same token the
 * app's own requests carry, got the way the app gets it.
 */
const api = (page, method, path, body) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const token = await fetch("/backend/login/access_token", { credentials: "include" });
      const { access_token } = await token.json();
      const response = await fetch(`/backend${path}`, {
        method,
        credentials: "include",
        headers: {
          Authorization: `Bearer ${access_token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { method, path, body },
  );

const openAdmin = async (page, panel) => {
  await page.goto(`${APP}/admin${panel ? `?panel=${panel}` : ""}`, { waitUntil: "networkidle", timeout: 90_000 });
};

/** The course pickers are searchable lists (`SearchSelect.svelte`), each named for what it picks. */

/** Every option a picker lists, read with its list open, then closed again. */
const optionsOf = async (page, picker) => {
  await picker.waitFor({ timeout: 30_000 });
  await picker.click();
  const list = page.getByRole("listbox");
  await list.getByRole("option").first().waitFor({ timeout: 30_000 });
  const labels = (await list.getByRole("option").allTextContents()).map((label) => label.trim());
  await picker.press("Escape");
  return labels;
};

const choose = async (page, picker, label) => {
  await picker.click();
  await page.getByRole("listbox").getByRole("option", { name: label, exact: true }).click();
};

/** A panel's one button, whatever it says ("Create course", "Copy"): `Executor.svelte`. */
const ACTION = '[data-region="panel-action"]';

/** The panels listed down the side, by the name `?panel=` takes (`catalogue.ts`). */
const panelsOffered = async (page) => {
  await page.locator("[data-panel]").first().waitFor({ timeout: 30_000 });
  return page.locator("[data-panel]").evaluateAll((buttons) => buttons.map((button) => button.dataset.panel));
};

const choosePanel = async (page, name) => {
  await page.locator(`[data-panel="${name}"]`).click();
  await page.locator(ACTION).waitFor({ timeout: 30_000 });
};

/** The course picker a panel shows, once its list of courses has come back. */
const coursePicker = (page) => page.getByRole("combobox", { name: "Course", exact: true });

/** How many history entries are titled `title`. */
const entries = (page, title) =>
  page.evaluate((title) => [...document.querySelectorAll("#jsontree h2")].filter((h) => h.textContent?.trim() === title).length, title);

/** Press the panel's button and wait for the history entry that says it finished. */
const execute = async (page, done) => {
  const before = await entries(page, done);
  await page.locator(ACTION).click();
  await page.waitForFunction(
    ([title, before]) =>
      [...document.querySelectorAll("#jsontree h2")].filter((h) => h.textContent?.trim() === title).length > before,
    [done, before],
    { timeout: 60_000 },
  );
};

/** The link the Share button hands out, read off the popover it opens. */
const shareLink = async (page) => {
  await page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  const input = page.locator("[data-region=share-link] input");
  await input.waitFor({ timeout: 30_000 });
  const link = await input.inputValue();
  await page.keyboard.press("Escape");
  if (!link.includes("user=")) throw new Error(`no share link found (${link})`);
  return link;
};

const browser = await launch();
const contexts = [];
const as = async (email) => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, ...recording({ width: 1400, height: 900 }) });
  contexts.push(context);
  return signIn(context, email);
};

try {
  // ---- The platform admin sets up the two courses and their people. ----
  const admin = await as(ADMIN);
  await openAdmin(admin);
  const adminPanels = await panelsOffered(admin);
  check(
    PLATFORM_ONLY.every((name) => adminPanels.includes(name)),
    "a platform admin is offered every panel",
    adminPanels,
  );

  await choosePanel(admin, "CreateCourse");
  for (const name of [A, B]) {
    await admin.getByLabel("Name").fill(name);
    await execute(admin, `Create Course -- ${name}`);
  }

  await choosePanel(admin, "BatchCreateEnrollUsers");
  for (const [course, role, emails] of [
    [A, "instructor", [INSTRUCTOR, BOTH]],
    [A, "student", [STUDENT, CLASSMATE]],
    [B, "student", [INSTRUCTOR]],
    [B, "assistant", [BOTH]],
  ]) {
    await choose(admin, coursePicker(admin), course);
    await admin.getByLabel("Role in the course").selectOption(role);
    await admin.getByPlaceholder("Emails, one to a line").fill(emails.join("\n"));
    await execute(admin, `Done -- ${emails.length}/${emails.length} enrolled`);
  }
  await shot(admin, "admin");

  const { body: adminCourses } = await api(admin, "GET", "/admin/course/list");
  const idOf = Object.fromEntries(adminCourses.courses.map((c) => [c.name, c.id]));
  check(Boolean(idOf[A] && idOf[B]), "both courses exist", Object.keys(idOf));

  // An activity in B for the instructor to be refused, made by the admin.
  const inB = await api(admin, "POST", "/admin/course_event/create", {
    course_id: idOf[B],
    name: `B work ${RUN}`,
    description: "",
    chat_endpoint: "",
    release_local: new Date(Date.now() - 86_400_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check(inB.status === 200, "a platform admin makes an activity in any course", inB);
  // A file in it, so that opening its workspace has a tree to show.
  await api(admin, "POST", "/admin/fs/starter_files", {
    course_event_id: inB.body?.id,
    starter_files: { "notes.md": { content: "# B\n" } },
  });

  // ---- The instructor of A, a student in B. ----
  const instructor = await as(INSTRUCTOR);
  await openAdmin(instructor);
  const staffPanels = await panelsOffered(instructor);
  check(
    !PLATFORM_ONLY.some((name) => staffPanels.includes(name)) && staffPanels.includes("CourseEventSetup"),
    "an instructor is offered the course and activity panels and none of the platform's",
    staffPanels,
  );

  await choosePanel(instructor, "CreateCourseEvent");
  const theirs = await optionsOf(instructor, coursePicker(instructor));
  check(theirs.length === 1 && theirs[0] === A, "an instructor's course picker lists the course they teach, alone", theirs);
  await shot(instructor, "instructor");

  const listed = await api(instructor, "GET", "/admin/course/list");
  check(
    listed.status === 200 && listed.body.courses.map((c) => c.name).join() === A,
    "an instructor lists only the course they staff",
    listed,
  );

  const later = await api(instructor, "POST", "/admin/course_event/create", {
    course_id: idOf[A],
    name: `Later ${RUN}`,
    description: "",
    chat_endpoint: "",
    release_local: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check(later.status === 200, "an instructor makes an activity in their course", later);

  const open = await api(instructor, "POST", "/admin/course_event/create", {
    course_id: idOf[A],
    name: `Open ${RUN}`,
    description: "",
    chat_endpoint: "",
    release_local: new Date(Date.now() - 86_400_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  const starter = await api(instructor, "POST", "/admin/fs/starter_files", {
    course_event_id: open.body?.id,
    starter_files: { "main.py": { content: 'print("hello")\n' } },
  });
  check(open.status === 200 && starter.status === 200, "...and gives it starter files", { open, starter });

  const refused = await api(instructor, "POST", "/admin/course_event/create", {
    course_id: idOf[B],
    name: `Not mine ${RUN}`,
    description: "",
    chat_endpoint: "",
    release_local: new Date().toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check(refused.status === 403, "an instructor is refused an activity in a course where they are a student", refused);

  const notTheirs = await api(instructor, "GET", `/admin/fs/starter_files?course_event_id=${inB.body?.id}`);
  check(notTheirs.status === 403, "...and the starter files of that course's activity", notTheirs);

  const platform = await api(instructor, "POST", "/admin/course/create", { name: `Nope ${RUN}` });
  check(platform.status === 403, "an instructor cannot make a course", platform);

  await openAdmin(instructor, "CreateUser");
  await instructor.locator("[data-panel]").first().waitFor({ timeout: 30_000 });
  const forms = await instructor.locator(ACTION).count();
  check(forms === 0, "a platform panel named in the address shows nothing to an instructor", forms);

  // ---- Staff of both courses administer both. ----
  const both = await as(BOTH);
  await openAdmin(both);
  await choosePanel(both, "CreateCourseEvent");
  const bothPicks = await optionsOf(both, coursePicker(both));
  check(
    [...bothPicks].sort().join() === [A, B].sort().join(),
    "somebody on the staff of two courses has both in their course picker",
    bothPicks,
  );
  await shot(both, "staff-of-both");

  // ---- Without an activity, the workspace page lists every course. ----
  await instructor.goto(`${APP}/app/`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await instructor.locator("[data-course-id]").first().waitFor({ timeout: 60_000 });
  const listedCourses = await instructor.evaluate(() =>
    [...document.querySelectorAll("[data-course-id]")].map((section) => ({
      name: section.getAttribute("data-course"),
      role: section.querySelector('[data-region="role"]')?.textContent?.trim(),
      manage: Boolean(section.querySelector('[data-region="manage"]')),
      open: [...section.querySelectorAll('[data-region="activity"]')].map((a) => a.textContent?.trim()),
    })),
  );
  const listedA = listedCourses.find((course) => course.name === A);
  const listedB = listedCourses.find((course) => course.name === B);
  check(
    listedA?.role === "Instructor" && listedA.manage && listedB?.role === "Student" && !listedB.manage,
    "the workspace page lists both courses, with the role in each and Manage only where they teach",
    listedCourses,
  );
  check(listedB?.open.includes(`B work ${RUN}`), "...and the activity they may open as a student", listedB);
  await shot(instructor, "courses");
  await Promise.all([
    instructor.waitForURL((url) => url.searchParams.has("activity"), { timeout: 60_000 }),
    instructor.locator(`[data-course="${B}"] [data-region="activity"]`).first().click(),
  ]);
  await treeShown(instructor);
  check(true, "following it opens that activity's workspace");

  // ---- Who waits for an activity's release. ----
  const student = await as(STUDENT);
  const seen = async (page) =>
    (await api(page, "GET", "/course-event/all")).body.courses.find((course) => course.name === A)?.activities ?? [];
  const entry = (events, name) => events.find((e) => e.name === name);
  const byInstructor = await seen(instructor);
  const byStudent = await seen(student);
  check(entry(byInstructor, `Later ${RUN}`)?.available === true, "next week's activity is open to the instructor", byInstructor);
  check(entry(byStudent, `Later ${RUN}`)?.available === false, "...and waits for the student", byStudent);
  check(entry(byStudent, `Open ${RUN}`)?.available === true, "yesterday's is open to the student", byStudent);

  // ---- A workspace shared in an activity that is not peer-to-peer. ----
  await openWorkspace(student, `/app/?activity=${open.body.slug}`);
  const link = await shareLink(student);
  await shot(student, "student");

  const following = await instructor.context().newPage();
  await openWorkspace(following, link);
  check(true, "the instructor follows a student's link into a non-peer-to-peer workspace");
  await shot(following, "instructor-joined");

  const classmate = await as(CLASSMATE);
  const [answer] = await Promise.all([
    classmate.waitForResponse((r) => r.url().includes("/workspace/default/owner"), { timeout: 90_000 }),
    classmate.goto(new URL(link, APP).href, { waitUntil: "domcontentloaded", timeout: 90_000 }),
  ]);
  check(answer.status() === 400, "a classmate following the same link is turned away", answer.status());
  // A short look, not `treeShown`'s two minutes: the refusal has already come back.
  await classmate.waitForTimeout(5_000);
  const files = await classmate.evaluate(
    () => document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0,
  );
  check(files === 0, "...and sees no files", files);

  // ---- A student has no admin page. ----
  const [gate] = await Promise.all([
    student.waitForResponse((r) => r.url().includes("/admin/check"), { timeout: 60_000 }),
    openAdmin(student),
  ]);
  check(gate.status() === 403, "a student is refused the admin page", gate.status());
  check((await student.locator("[data-panel]").count()) === 0, "...and is offered no panels");
  await student.locator('[data-region="error"][data-status="403"]').waitFor({ timeout: 30_000 });
  check(
    (await student.locator('[data-region="error"] h1').textContent())?.trim() === "Course admin is for course staff",
    "...and is told who the page is for",
  );
  await shot(student, "student-admin");
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  await browser.close();
}

if (failures.length) {
  console.log(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
