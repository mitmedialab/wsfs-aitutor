/**
 * An activity's starter files keep their folders.
 *
 *   node browser/starter-folders.mjs
 *
 * Signs in as the seeded admin, makes a new activity in the seeded course,
 * and gives it two starter files: one at the top, one in a folder. A new
 * student then opens it, and must find the second inside its folder, and
 * not a copy of it at the top of the workspace as well. Each run adds an activity to the seeded course,
 * named with the time of the run.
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
    iso_date: new Date(Date.now() - 60_000).toISOString(),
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
  // The server puts starter files into a new workspace, and the page places
  // any it does not see appear within two seconds (`raceToInitFilesystem` in
  // `routes/app/+page.svelte`). Wait out both, so a file the page put in the
  // wrong place has had time to show up.
  await student.waitForTimeout(6_000);
  const top = (await rows(student)).filter((row) => row.level === "1").map((row) => row.name).sort();
  check("the top holds the folder and the top-level file, and nothing from inside the folder", JSON.stringify(top) === JSON.stringify(["notes.md", "week1"]), JSON.stringify(top));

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
} catch (e) {
  check("no exception", false, e.message.split("\n")[0]);
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED of ${results.length}` : `all ${results.length} ok`);
process.exit(failed ? 1 : 0);
