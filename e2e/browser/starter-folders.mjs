/**
 * An activity's starter files keep their folders, and each reaches a
 * workspace once.
 *
 *   node browser/starter-folders.mjs
 *
 * Signs in as the seeded admin, makes a new activity in the seeded course,
 * and gives it two starter files: one at the top, one in a folder. A new
 * student then opens it, and must find the second inside its folder, and
 * not a copy of it at the top of the workspace as well.
 *
 * Then the rule the server keeps (`backend/routes/workspace/starter_files.py`):
 * the student deletes the top-level file and reloads, and it must not come
 * back; the admin adds a third starter file, and after another reload it
 * must be in the student's existing workspace, with the deleted one still
 * gone. Each run adds an activity to the seeded course, named with the time
 * of the run.
 *
 * Options, all environment:
 *   SHOTS     a folder for screenshots   (default: none)
 */
import { launch, newContext, enroll, enter, APP } from "./agent.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

/** Call the API as whoever the page is signed in as, with the token the app would use. */
const api = (page, method, path, body) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const { access_token } = await (await fetch("/backend/login/access_token", { credentials: "include" })).json();
      const response = await fetch(`/backend${path}`, {
        method,
        credentials: "include",
        headers: { Authorization: `Bearer ${access_token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { method, path, body },
  );

/** The names at the top of the explorer, sorted. */
const top = async (page) => (await rows(page)).filter((row) => row.level === "1").map((row) => row.name).sort();

/** Reload, and wait for the explorer to show at least one row again. */
const reload = async (page) => {
  await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
  await page.waitForFunction(
    () => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    undefined,
    { timeout: 120_000 },
  );
};

/** Every row of the explorer, by name, with how deep it sits (`aria-level`: 1 is the top). */
const rows = (page) =>
  page.evaluate(() =>
    [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].map((row) => ({
      name: row.getAttribute("aria-label"),
      level: row.getAttribute("aria-level"),
    })),
  );

const stamp = Date.now().toString(36);
const browser = await launch();
try {
  const admin = await (await newContext(browser)).newPage();
  await admin.goto(`${APP}/backend/dev/session?email=${encodeURIComponent("admin@example.edu")}&route=${encodeURIComponent("/admin")}`, {
    waitUntil: "networkidle",
    timeout: 90_000,
  });
  const courses = await api(admin, "GET", "/admin/course/list");
  const course = courses.body?.courses?.find(((one) => one.name === "Intro to Programming"));
  check("the seeded course is there", course !== undefined, JSON.stringify(courses).slice(0, 120));

  const made = await api(admin, "POST", "/admin/course_event/create", {
    course_id: course.id,
    name: `Starter folders ${stamp}`,
    description: "",
    chat_endpoint: "",
    release_local: new Date(Date.now() - 60_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check("a new activity", made.status === 200 && made.body?.slug, JSON.stringify(made));

  const placed = await api(admin, "POST", "/admin/fs/starter_files", {
    course_event_id: made.body.id,
    starter_files: {
      "notes.md": { content: "# Notes\n" },
      "week1/hello.py": { content: 'print("hello from week 1")\n' },
    },
  });
  check("its starter files are set", placed.status === 200, JSON.stringify(placed));

  const email = `starter-folders-${stamp}@example.edu`;
  enroll(email);
  const student = await enter(await newContext(browser), { email, activity: made.body.slug });
  await student.waitForFunction(
    () => [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].length >= 2,
    undefined,
    { timeout: 30_000 },
  );
  // The server places starter files before `/workspace/default` answers, and
  // the page places none. Wait a little all the same, so a file put in the
  // wrong place by anything has had time to show up.
  await student.waitForTimeout(6_000);
  const atTheTop = await top(student);
  check("the top holds the folder and the top-level file, and nothing from inside the folder", JSON.stringify(atTheTop) === JSON.stringify(["notes.md", "week1"]), JSON.stringify(atTheTop));

  await student.getByRole("treeitem", { name: "week1", exact: true }).click({ timeout: 30_000 });
  await student.waitForFunction(
    () => [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].length >= 3,
    undefined,
    { timeout: 30_000 },
  );
  const all = await rows(student);
  const hello = all.filter((row) => row.name === "hello.py").map((row) => row.level);
  check("the folder's file is inside it, and only there", JSON.stringify(hello) === JSON.stringify(["2"]), JSON.stringify(all));
  if (process.env.SHOTS) await student.screenshot({ path: `${process.env.SHOTS}/starter-folders.png` });

  // The student deletes the top-level starter file, through the same route
  // the page's own delete goes through, with the tokens the server issued.
  const opened = await api(student, "GET", `/workspace/default?slug_or_course_event_id=${made.body.slug}`);
  const workspace = opened.body?.raw_workspace_id;
  const initial = await api(student, "POST", `/wsfs/workspaces/${workspace}/initialize`, { outbox: [] });
  const notes = initial.body?.entries?.find((entry) => entry.name === "notes.md" && !entry.parent && !entry.deleted);
  check("the workspace holds notes.md", notes !== undefined, JSON.stringify(initial.body?.entries?.map((entry) => entry.name)));
  const deleted = await api(student, "POST", `/wsfs/workspaces/${workspace}/transactions`, {
    transaction: crypto.randomUUID(),
    op: "delete",
    id: notes.id,
    seen: {
      name_version: notes.name_version,
      parent_version: notes.parent_version,
      deleted_version: notes.deleted_version,
      content_version: notes.content_version ?? null,
    },
  });
  check("the student deletes notes.md", deleted.status === 200 && deleted.body?.rejected === false, JSON.stringify(deleted));

  await reload(student);
  await student.waitForTimeout(4_000);
  const afterDelete = await top(student);
  check("a deleted starter file does not come back after a reload", JSON.stringify(afterDelete) === JSON.stringify(["week1"]), JSON.stringify(afterDelete));

  // The admin adds a starter file to an activity whose workspace already exists.
  const added = await api(admin, "POST", "/admin/fs/starter_files", {
    course_event_id: made.body.id,
    starter_files: {
      "notes.md": { content: "# Notes\n" },
      "week1/hello.py": { content: 'print("hello from week 1")\n' },
      "later.md": { content: "# Added after the workspace was made\n" },
    },
  });
  check("the admin adds later.md", added.status === 200 && added.body?.actions?.includes("Created later.md"), JSON.stringify(added));

  await reload(student);
  await student.waitForFunction(
    () => [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some((row) => row.getAttribute("aria-label") === "later.md"),
    undefined,
    { timeout: 30_000 },
  ).catch(() => undefined);
  const afterAdd = await top(student);
  check("a starter file added later reaches the existing workspace, and the deleted one stays gone", JSON.stringify(afterAdd) === JSON.stringify(["later.md", "week1"]), JSON.stringify(afterAdd));
  if (process.env.SHOTS) await student.screenshot({ path: `${process.env.SHOTS}/starter-folders-later.png` });
} catch (e) {
  check("no exception", false, e.message.split("\n")[0]);
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED of ${results.length}` : `all ${results.length} ok`);
process.exit(failed ? 1 : 0);
