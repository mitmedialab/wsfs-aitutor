/**
 * Where an activity's settings file stands is told to every page that has
 * it open, as the server checks it, and no page asks for it twice. See
 * FILESYSTEMS.md, "Files the app acts on".
 *
 *   1. the platform admin makes a course of this run's own, with an
 *      activity, and enrolls an instructor
 *   2. the instructor opens the activity's own files with settings.json
 *      first (`/app/embed/`, what the admin page frames): its tab says
 *      "Activity settings", and its top says it is in effect, saved by the
 *      admin who made the activity
 *   3. the admin changes what the chat is titled, through the admin route,
 *      from another browser: the instructor's page shows the new value and
 *      a new version in effect, with no reload
 *   4. the instructor types a link name that isn't one: the page says it
 *      isn't in effect and marks the field, with no reload
 *   5. a second page opened after that says the same at once
 *   6. the second page fixes it: the first says it is in effect again,
 *      saved by the instructor, with no reload
 *   7. each page fetched the list of watched files once, and never again
 *
 * Its own course, so nothing here changes what other scripts find in the
 * seeded one. Needs the stack up and the development seed
 * (admin@example.edu is a platform admin). Asks no model anything.
 *
 *   node e2e/browser/settings-status.mjs
 */
import { execFileSync } from "node:child_process";
import { APP, launch, newContext } from "./agent.mjs";
import { check as checked, finish, until } from "./collab.mjs";

/** A check, with what it found said only when it fails, as text. */
const check = (ok, what, detail = "") =>
  checked(ok, what, ok ? "" : typeof detail === "string" ? detail : JSON.stringify(detail));

const RUN = Date.now().toString(36);
const ADMIN = process.env.ADMIN ?? "admin@example.edu";
const COURSE = `Settings status ${RUN}`;
const STAFF = `ss-staff-${RUN}@example.edu`;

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

/** A page signed in as `email` at `route`, counting what it asks for the watched list. */
const signedIn = async (context, email, route = "/") => {
  const page = await context.newPage();
  page.listed = 0;
  page.on("request", (request) => {
    if (/\/wsfs\/workspaces\/[^/]+\/watched$/.test(new URL(request.url()).pathname)) page.listed += 1;
  });
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=${encodeURIComponent(route)}`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  return page;
};

/** Where the form on `page` says its file stands: the kind, the words, and the version in effect. */
const standing = async (page) => {
  const header = page.locator('[data-region="settings-standing"]');
  if ((await header.count()) === 0) return { kind: undefined, words: "", inEffect: undefined };
  return {
    kind: await header.getAttribute("data-standing"),
    words: ((await page.locator('[data-region="settings-standing-words"]').textContent()) ?? "").replace(/\s+/g, " ").trim(),
    inEffect: await header.getAttribute("data-in-effect"),
  };
};

/** The value a field of the form shows. */
const valueAt = (page, path) =>
  page.locator(`[data-path="${path}"] input`).first().inputValue().catch(() => undefined);

/** How many problems the form shows at a field. */
const problemsAt = (page, path) => page.locator(`[data-path="${path}"] > [data-region="field-problem"]`).count();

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
  const event = await api(admin, "POST", "/admin/activity/create", {
    course_id: courseId,
    name: `Status ${RUN}`,
    release_local: new Date(Date.now() - 86_400_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check(event.status === 200, "with an activity", event);
  const activity = event.body.id;
  const staffs = await newContext(browser);
  await (await signedIn(staffs, STAFF)).close();
  enroll(STAFF, "instructor");

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nthe instructor opens the activity's settings");
  const route = `/app/embed/?files=activity&activity=${activity}&open=settings.json`;
  const first = await signedIn(staffs, STAFF, route);
  first.on("pageerror", (error) => errors.push(`first: ${error.message}`));
  check(
    await until(first, async () => (await standing(first)).kind === "in-effect", 120_000),
    "the form says its file is in effect",
    await standing(first),
  );
  const tabs = await first.locator(".dv-tab").allInnerTexts();
  check(tabs.some((tab) => tab.includes("Activity settings")), "its tab says Activity settings", tabs);
  const opened = await standing(first);
  check(opened.words.includes(`saved by ${ADMIN}`), "saved by the admin who made the activity", opened.words);

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nthe admin changes what the chat is titled, elsewhere");
  const title = `Ask about status ${RUN}`;
  const set = await api(admin, "POST", "/admin/workspace/config", {
    activity_id: activity,
    config: { tutor_enabled: true, tutor: { chat_title: title } },
  });
  check(set.status === 200, "the admin route takes it", set);
  check(
    await until(
      first,
      async () => {
        const now = await standing(first);
        return now.kind === "in-effect" && now.inEffect !== opened.inEffect && (await valueAt(first, "tutor.chat_title")) === title;
      },
      30_000,
    ),
    "the instructor's page shows it, and a new version in effect, with no reload",
    { ...(await standing(first)), title: await valueAt(first, "tutor.chat_title") },
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nthe instructor types a link name that isn't one");
  await first.locator('[data-path="slug"] input').first().fill("Not A Link Name");
  check(
    await until(first, async () => (await standing(first)).kind === "refused" && (await problemsAt(first, "slug")) === 1, 30_000),
    "the page says it isn't in effect, and marks the field, with no reload",
    { ...(await standing(first)), marked: await problemsAt(first, "slug") },
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\na second page, opened after it");
  const second = await signedIn(staffs, STAFF, route);
  second.on("pageerror", (error) => errors.push(`second: ${error.message}`));
  check(
    await until(second, async () => (await standing(second)).kind === "refused" && (await problemsAt(second, "slug")) === 1, 120_000),
    "says the same at once",
    { ...(await standing(second)), marked: await problemsAt(second, "slug") },
  );

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nthe second page fixes it");
  await second.locator('[data-path="slug"] input').first().fill(`status-${RUN}`);
  check(
    await until(
      first,
      async () => {
        const now = await standing(first);
        return now.kind === "in-effect" && now.words.includes(`saved by ${STAFF}`) && (await problemsAt(first, "slug")) === 0;
      },
      30_000,
    ),
    "the first page says it is in effect again, saved by the instructor, with no reload",
    await standing(first),
  );

  // ── 7 ───────────────────────────────────────────────────────────────────
  await first.waitForTimeout(3_000);
  check(first.listed === 1 && second.listed === 1, "each page asked for the watched list once", {
    first: first.listed,
    second: second.listed,
  });
  check(errors.length === 0, "no page errors", errors);
} catch (error) {
  check(false, "the run finished", String(error?.stack ?? error));
} finally {
  await browser.close();
}
process.exit(finish());
