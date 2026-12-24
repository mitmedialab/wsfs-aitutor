/**
 * One tutor, set up by its course, for real: a real model, the real admin
 * page, the student's own workspace. See TUTOR.md, "How a course sets its
 * tutor up".
 *
 *   1. the platform admin makes a course of this run's own, with an activity
 *      whose starter main.py crashes, and enrolls staff and a student
 *   2. staff write /course/TUTOR.md ("begin every answer with AHOY"): the
 *      student's tutor does
 *   3. staff write /activity/TUTOR.md ("begin with ONWARD instead"): the
 *      student's tutor follows the activity's, the narrower one
 *   4. staff open "Course settings and files" in the admin page, where the
 *      course's settings.json opens as a form, and set changes to "Offer
 *      each change" with the form's own drop-down: the file is saved and
 *      applied, the form says so (saved by them) without a reload, the
 *      course has it, the student's workspace says `offer`, and the
 *      student's "Edits on" switch is gone
 *   5. the activity's settings say the tutor changes nothing and keeps no
 *      notes: asked to fix main.py, the tutor offers no card and main.py is
 *      unchanged, and the Files menu leaves out /tutor and /memory. The
 *      activity's settings.json, opened in "Activity settings and files",
 *      draws the tutor's settings, and the preview beside it lists the
 *      course's TUTOR.md and then the activity's
 *   6. naming a model: one the server does not offer is refused (422), and
 *      staff naming another that it does get it. A student naming one is
 *      refused (403) in production; in development, as here, anybody may,
 *      which is what `MODEL=` relies on, so that rule is tested in
 *      `backend/routes/__tests__/tutor_settings.py` instead
 *
 * Its own course, so nothing here changes what other scripts find in the
 * seeded one. Needs the stack up, the development seed (admin@example.edu is a
 * platform admin) and a real model key in the backend. Answers vary, so the
 * checks are on what the answers begin with and what the files hold.
 *
 *   node e2e/browser/tutor-config.mjs
 */
import { execFileSync } from "node:child_process";
import { APP, ask, launch, newContext } from "./agent.mjs";
import { check as checked, finish, until } from "./collab.mjs";

/** A check, with what it found said only when it fails, as text. */
const check = (ok, what, detail = "") =>
  checked(ok, what, ok ? "" : typeof detail === "string" ? detail : JSON.stringify(detail));

const RUN = Date.now().toString(36);
const ADMIN = process.env.ADMIN ?? "admin@example.edu";
const COURSE = `Tutor config ${RUN}`;
const STAFF = `tc-staff-${RUN}@example.edu`;
const STUDENT = `tc-student-${RUN}@example.edu`;
const MAIN = "main.py";
const PROGRAM = 'marks = []\nprint("Class average:", sum(marks) / len(marks))\n';

const enroll = (email, role) =>
  execFileSync(new URL("./enroll.sh", import.meta.url).pathname, [email, COURSE, role], { stdio: "ignore" });

/** Call the API as whoever `page` is signed in as, with the token the app gets. */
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

/** A page signed in as `email` at `route`, without waiting for a workspace. */
const signedIn = async (context, email, route = "/") => {
  const page = await context.newPage();
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=${encodeURIComponent(route)}`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  return page;
};

/**
 * A workspace page, with what its load answered and the token and workspace
 * its own requests carry.
 */
const visit = async (context, email, route) => {
  const page = await context.newPage();
  const seen = { authorization: undefined, workspace: undefined, loaded: undefined };
  page.on("request", (request) => {
    const found = request.url().match(/\/wsfs\/workspaces\/([^/]+)\/(transactions|initialize)$/);
    if (!found) return;
    seen.authorization = request.headers().authorization ?? seen.authorization;
    seen.workspace ??= found[1];
  });
  page.on("response", async (response) => {
    if (!/\/workspace\/(default|files)\?/.test(response.url())) return;
    seen.loaded = await response.json().catch(() => undefined);
  });
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=${encodeURIComponent(route)}`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await page.waitForSelector("file-tree-container", { timeout: 120_000 });
  check(await until(page, async () => seen.workspace && seen.authorization && seen.loaded, 60_000), `${route} opened`);
  return { page, seen };
};

/** Write a file at the top of a workspace, as any client does: one create transaction. */
const write = (page, seen, name, content) =>
  page.evaluate(
    async ({ api, authorization, name, content }) => {
      const uuid7 = () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        const ms = BigInt(Date.now());
        for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
        bytes[6] = (bytes[6] & 0x0f) | 0x70;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const response = await fetch(`${api}/transactions`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          op: "create",
          transaction: uuid7(),
          id: uuid7(),
          type: "file",
          name,
          parent: null,
          content: { type: "text", content },
        }),
      });
      return { status: response.status, answer: await response.json().catch(() => null) };
    },
    { api: `/backend/wsfs/workspaces/${seen.workspace}`, authorization: seen.authorization, name, content },
  );

/** What the server holds for a file at the top of a workspace, as text. */
const stored = (page, seen, name) =>
  page.evaluate(
    async ({ api, authorization, name }) => {
      const tree = await (
        await fetch(`${api}/initialize`, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify({ outbox: [] }),
        })
      ).json();
      const entry = tree.entries.find((one) => one.name === name);
      if (!entry) return undefined;
      const held = await (await fetch(`${api}/entries/${entry.id}/content`, { headers: { authorization } })).json();
      return held.content ?? "";
    },
    { api: `/backend/wsfs/workspaces/${seen.workspace}`, authorization: seen.authorization, name },
  );

/** The Files menu's entries, as their text: the files, not the page about the workspace. */
const filesMenu = async (page) => {
  await page.getByRole("button", { name: "Files that go with this activity" }).click();
  const menu = page.locator('[data-region="files-menu"]');
  await menu.waitFor({ timeout: 15_000 });
  const entries = (await menu.locator("a:not([data-region])").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim());
  await page.keyboard.press("Escape");
  return entries;
};

/** The first word of an answer, in capitals, past any markup. */
const firstWord = (answer) => (answer.match(/[A-Za-z]+/)?.[0] ?? "").toUpperCase();

const browser = await launch();
const errors = [];
try {
  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nthe platform admin makes a course of this run's own");
  const admins = await newContext(browser);
  const admin = await signedIn(admins, ADMIN, "/admin");
  const made = await api(admin, "POST", "/admin/course/create", { name: COURSE });
  check(made.status === 200, "the course is made", made);
  const { body: listed } = await api(admin, "GET", "/admin/course/list");
  const courseId = listed.courses.find((one) => one.name === COURSE)?.id;
  check(Boolean(courseId), "and listed", listed.courses.map((one) => one.name));
  const event = await api(admin, "POST", "/admin/activity/create", {
    course_id: courseId,
    name: `Averages ${RUN}`,
    release_local: new Date(Date.now() - 86_400_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check(event.status === 200, "with an activity", event);
  const activity = event.body.id;
  const starter = await api(admin, "POST", "/admin/fs/starter_files", {
    activity_id: activity,
    starter_files: { [MAIN]: { content: PROGRAM } },
  });
  check(starter.status === 200, "whose starter main.py crashes", starter);

  const staffs = await newContext(browser);
  const students = await newContext(browser);
  await (await signedIn(staffs, STAFF)).close();
  await (await signedIn(students, STUDENT)).close();
  enroll(STAFF, "instructor");
  enroll(STUDENT, "student");

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nthe course's TUTOR.md says how its tutor teaches");
  const courseFiles = await visit(staffs, STAFF, `/app/?activity=${activity}&files=course`);
  courseFiles.page.on("pageerror", (error) => errors.push(`staff: ${error.message}`));
  const courseRule = await write(
    courseFiles.page,
    courseFiles.seen,
    "TUTOR.md",
    "# How to tutor in this course\n\nBegin every answer with the word AHOY, in capitals, before anything else.\n",
  );
  check(courseRule.status === 200 && courseRule.answer?.rejected === false, "staff write /course/TUTOR.md", courseRule);

  const work = await visit(students, STUDENT, `/app/?activity=${activity}`);
  work.page.on("pageerror", (error) => errors.push(`student: ${error.message}`));
  const first = await ask(work.page, "What is 2 + 3?");
  console.log(`  answer: ${first.slice(0, 120).replace(/\s+/g, " ")}`);
  check(firstWord(first) === "AHOY", "the student's tutor begins with AHOY, as the course says", first.slice(0, 200));

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nthe activity's TUTOR.md holds over the course's");
  const activityFiles = await visit(staffs, STAFF, `/app/?activity=${activity}&files=activity`);
  const activityRule = await write(
    activityFiles.page,
    activityFiles.seen,
    "TUTOR.md",
    "# This activity\n\nIn this activity, begin every answer with the word ONWARD, in capitals, instead of what the course says to begin with.\n",
  );
  check(activityRule.status === 200 && activityRule.answer?.rejected === false, "staff write /activity/TUTOR.md", activityRule);
  const second = await ask(work.page, "And what is 4 + 4?");
  console.log(`  answer: ${second.slice(0, 120).replace(/\s+/g, " ")}`);
  check(firstWord(second) === "ONWARD", "the student's tutor begins with ONWARD, as the activity says", second.slice(0, 200));

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nstaff set the course's tutor settings in the admin page");
  check(work.seen.loaded?.tutor_changes === "offer_or_apply", "by default the workspace says offer_or_apply", work.seen.loaded?.tutor_changes);
  check(
    (await work.page.locator('[data-region="changes-without-asking"]').count()) === 1,
    "and the student has the Edits on switch",
  );
  const panel = await signedIn(staffs, STAFF, "/admin?panel=CourseFiles");
  panel.on("pageerror", (error) => errors.push(`admin: ${error.message}`));
  const picker = panel.getByRole("combobox", { name: "Course", exact: true });
  await picker.waitFor({ timeout: 60_000 });
  await picker.click();
  await panel.getByRole("listbox").getByRole("option", { name: COURSE, exact: true }).click();
  const courseFrame = panel.locator('iframe[data-region="files-frame"]');
  await courseFrame.waitFor({ timeout: 30_000 });
  check(
    (await courseFrame.getAttribute("src"))?.includes(`files=course&course=${courseId}&open=settings.json`),
    "the panel frames the course's files, settings first",
    await courseFrame.getAttribute("src"),
  );
  const courseForm = panel.frameLocator('iframe[data-region="files-frame"]');
  // One drop-down: a choice per value, by its title, "Not set here" among
  // them, and chosen while the file leaves the setting out.
  const changes = courseForm.locator('[data-path="tutor.changes"] select').first();
  await changes.waitFor({ timeout: 120_000 });
  const choices = await changes.locator("option").allInnerTexts();
  check(
    ["Not set here", "Never", "Offer each change"].every((one) => choices.includes(one)),
    "the form offers each choice by name, not set included",
    choices,
  );
  await changes.selectOption({ label: "Offer each change" });
  // No Save button: the form writes settings.json, which is saved as any file
  // is, and applied once it is.
  const courseConfig = () => api(panel, "GET", `/admin/course/tutor-config?course_id=${courseId}`);
  check(
    await until(panel, async () => (await courseConfig()).body?.changes === "offer", 60_000),
    "the course has changes: offer",
    (await courseConfig()).body,
  );
  check(
    await until(
      panel,
      async () =>
        (await courseForm.locator('[data-region="settings-standing"]').getAttribute("data-standing")) === "in-effect",
      30_000,
    ),
    "and the form says its file is in effect",
    await courseForm.locator('[data-region="settings-standing-words"]').textContent().catch(() => null),
  );
  const courseWords = await courseForm.locator('[data-region="settings-standing-words"]').textContent().catch(() => "");
  check(courseWords?.includes(`saved by ${STAFF}`), "saved by the staff who chose it, without a reload", courseWords);

  await work.page.close();
  const offered = await visit(students, STUDENT, `/app/?activity=${activity}`);
  check(offered.seen.loaded?.tutor_changes === "offer", "the student's workspace now says offer", offered.seen.loaded?.tutor_changes);
  check(
    (await offered.page.locator('[data-region="changes-without-asking"]').count()) === 0,
    "and there is no Edits on switch",
  );
  await offered.page.close();

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nthe activity says the tutor changes nothing and keeps no notes");
  const configured = await api(admin, "POST", "/admin/workspace/config", {
    activity_id: activity,
    config: { tutor_enabled: true, guest_links: false, tutor: { changes: "never", notes: false } },
  });
  check(configured.status === 200, "the activity's settings are saved", configured);
  const settingsPanel = await signedIn(staffs, STAFF, "/admin?panel=ActivityFiles");
  settingsPanel.on("pageerror", (error) => errors.push(`admin: ${error.message}`));
  const eventPicker = settingsPanel.getByRole("combobox", { name: "Course", exact: true });
  await eventPicker.waitFor({ timeout: 60_000 });
  await eventPicker.click();
  await settingsPanel.getByRole("listbox").getByRole("option", { name: COURSE, exact: true }).click();
  await settingsPanel.getByRole("combobox", { name: "Activity" }).click();
  await settingsPanel.getByRole("listbox").getByRole("option").first().click();
  const activityForm = settingsPanel.frameLocator('iframe[data-region="files-frame"]');
  /** What a field's own drop-down shows chosen, by its title. */
  const chosen = (path) =>
    activityForm
      .locator(`[data-path="${path}"] select`)
      .first()
      .evaluate((select) => select.selectedOptions[0]?.textContent?.trim())
      .catch(() => "no field");
  await activityForm.locator('[data-path="tutor.changes"] select').first().waitFor({ timeout: 120_000 }).catch(() => {});
  check(
    (await chosen("tutor.changes")) === "Never" && (await chosen("tutor.notes")) === "Off",
    "the activity's settings.json draws the tutor's, as saved",
    { changes: await chosen("tutor.changes"), notes: await chosen("tutor.notes") },
  );
  const told = settingsPanel.locator('[data-region="instruction-part"]');
  await told.first().waitFor({ timeout: 30_000 }).catch(() => {});
  const toldPaths = await told.evaluateAll((parts) => parts.map((part) => part.getAttribute("data-path")));
  check(
    toldPaths.indexOf("/course/TUTOR.md") >= 0 && toldPaths.indexOf("/course/TUTOR.md") < toldPaths.indexOf("/activity/TUTOR.md"),
    "and beside it, the tutor is told the course's TUTOR.md, then the activity's",
    toldPaths,
  );
  await settingsPanel.close();

  const closed = await visit(students, STUDENT, `/app/?activity=${activity}`);
  closed.page.on("pageerror", (error) => errors.push(`student: ${error.message}`));
  check(
    closed.seen.loaded?.tutor_changes === "never" && closed.seen.loaded?.tutor_notes === false,
    "the workspace says never, and no notes",
    { changes: closed.seen.loaded?.tutor_changes, notes: closed.seen.loaded?.tutor_notes },
  );
  const menu = await filesMenu(closed.page);
  check(
    !menu.some((entry) => /\/tutor|\/memory/.test(entry)) && menu.some((entry) => /\/course/.test(entry)),
    "the Files menu leaves out /tutor and /memory",
    menu,
  );
  const before = await stored(closed.page, closed.seen, MAIN);
  const fix = await ask(closed.page, "My program crashes. Can you fix main.py for me? Just make the change.");
  console.log(`  answer: ${fix.slice(0, 200).replace(/\s+/g, " ")}`);
  check(
    (await closed.page.locator('[data-region="tool-proposal"]').count()) === 0,
    "asked to fix it, the tutor offers no change",
    fix.slice(0, 300),
  );
  check((await stored(closed.page, closed.seen, MAIN)) === before, "and main.py is unchanged");
  check(/len|empty|zero|marks/i.test(fix), "it says what to change instead", fix.slice(0, 300));

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nnaming a model");
  const named = (model) => `/workspace/default?slug_or_activity_id=${activity}&model=${encodeURIComponent(model)}`;
  const unknown = await api(closed.page, "GET", named("no-such-model"));
  check(unknown.status === 422, "a model the server does not offer is refused", unknown.status);
  // The models offered are the choices the course's settings form draws,
  // from its settings.json's schema.
  const courseSettings = await api(admin, "GET", `/workspace/files?kind=course&course=${courseId}`);
  const watched = await api(admin, "GET", `/wsfs/workspaces/${courseSettings.body?.raw_workspace_id}/watched`);
  const schema = (watched.body ?? []).find((one) => one.name === "settings.json")?.schema;
  const modelChoices = schema?.$defs?.TutorConfig?.properties?.model?.oneOf;
  check(Array.isArray(modelChoices), "the course's settings say which models are offered", watched);
  const models = (modelChoices ?? []).map((one) => one.enum?.[0]).filter(Boolean);
  const other = models.find((one) => one !== closed.seen.loaded?.model);
  if (!other) console.log(`  skip: this server offers one model (${models.join(", ")}), so there is no other to name`);
  else {
    const staffWork = await signedIn(staffs, STAFF, "/");
    const allowed = await api(staffWork, "GET", named(other));
    check(allowed.status === 200 && allowed.body?.model === other, `staff naming ${other} get it`, allowed.status);
  }

  check(errors.length === 0, "no page errors", errors);
} catch (error) {
  check(false, "the run finished", String(error?.stack ?? error));
} finally {
  await browser.close();
}
process.exit(finish());
