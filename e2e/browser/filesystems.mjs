/**
 * The file systems beside a person's work, for real: staff, a student, a real
 * model. See FILESYSTEMS.md.
 *
 *   1. staff open the course's files and write in them: a README and a skill
 *      (once: the seeded course keeps them from one run to the next) and a
 *      file of this run's own, which their tree shows
 *   2. a student opens the course's files: they read them, and the server
 *      refuses them a write
 *   3. the student opens their tutor's notes (/tutor) and what tutors
 *      remember (/memory) in two more tabs, both empty, then asks in their
 *      work a question only the course README answers, and asks the tutor to
 *      keep track of their progress. The answer has it, the tutor writes a
 *      progress.md in /tutor or /memory, and that tab shows it appear
 *      without a reload. The server refuses the student a write there too.
 *   4. asked to check its claim, the tutor writes a Python file in /tutor
 *      that imports the student's file, and runs it with run_file. What it
 *      printed is right, and the student's file is unchanged.
 *   5. asked to bring its progress file up to date and say how it has
 *      changed, it edits the file in place and reads its history
 *      (file_history): one file, more than one version.
 *   6. the Files menu leads from the work to the tutor's notes, each entry
 *      named by the folder the tutor knows it as
 *   7. the student shares their work and staff join it. Staff asking there
 *      get the STUDENT'S notes, read only (`filesystems.learner`): the answer
 *      says what the student's progress file says, the file is unchanged,
 *      staff's own /memory stays empty, and their Files menu's /tutor opens
 *      the same notes the tutor read
 *
 * Needs the stack up and a real model key in the backend. Answers vary, so
 * the checks are on what the answers show and the files hold, not wording.
 *
 *   node e2e/browser/filesystems.mjs
 */
import { execFileSync } from "node:child_process";
import { APP, ask, editorText, files, launch, newContext, openFile } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";

const ACTIVITY = "week-1-python";
const stamp = Date.now().toString(36);
const STAFF = `fs-staff-${stamp}@example.edu`;
const STUDENT = `fs-student-${stamp}@example.edu`;
/** Something only the course's README says. */
const MASCOT = "Pemberton";
const README = `# Intro to Programming\n\nThe course mascot is a heron named ${MASCOT}.\n`;
const SKILL =
  "---\nname: errors\ndescription: How to help with a crash: ask what they expected first.\n---\n\n" +
  "# Errors\n\nAsk what they expected to happen before explaining the traceback.\n";
const MODULE = `grades_${stamp}`;
const GRADES = "def average(marks):\n    return sum(marks) / len(marks)\n";

const enroll = (email, role) =>
  execFileSync(new URL("./enroll.sh", import.meta.url).pathname, [email, "Intro to Programming", role], {
    stdio: "ignore",
  });

/** The workspace a page opened and the token it used, as its requests show them. */
const watch = (page) => {
  const seen = { authorization: undefined, workspace: undefined };
  page.on("request", (request) => {
    const found = request.url().match(/\/wsfs\/workspaces\/([^/]+)\/(transactions|initialize)$/);
    if (!found) return;
    seen.authorization = request.headers().authorization ?? seen.authorization;
    seen.workspace ??= found[1];
  });
  return seen;
};

/** A page signed in as `email`, at `route`, with its workspace open. */
const visit = async (context, email, route) => {
  const page = await context.newPage();
  const seen = watch(page);
  await page.goto(
    `${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=${encodeURIComponent(route)}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  await page.waitForSelector("file-tree-container", { timeout: 120_000 });
  check(await until(page, async () => seen.workspace && seen.authorization, 60_000), `${route} opened`);
  return { page, seen };
};

/** One create transaction, as any client makes one: its status and answer. */
const created = (page, seen, name, { content = "", parent = null, folder = false } = {}) =>
  page.evaluate(
    async ({ api, authorization, name, content, parent, folder }) => {
      const uuid7 = () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        const ms = BigInt(Date.now());
        for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
        bytes[6] = (bytes[6] & 0x0f) | 0x70;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const id = uuid7();
      const response = await fetch(`${api}/transactions`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          op: "create",
          transaction: uuid7(),
          id,
          type: folder ? "folder" : "file",
          name,
          parent,
          content: folder ? null : { type: "text", content },
        }),
      });
      return { status: response.status, id, answer: await response.json().catch(() => null) };
    },
    { api: `/backend/wsfs/workspaces/${seen.workspace}`, authorization: seen.authorization, name, content, parent, folder },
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

const browser = await launch();
const errors = [];
try {
  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nstaff write the course's files");
  const staffs = await newContext(browser);
  await (await staffs.newPage()).goto(`${APP}/backend/dev/session?email=${encodeURIComponent(STAFF)}&route=%2F`);
  enroll(STAFF, "instructor");
  const course = await visit(staffs, STAFF, `/app/?activity=${ACTIVITY}&files=course`);
  course.page.on("pageerror", (error) => errors.push(`staff: ${error.message}`));
  check(await course.page.getByText("Course files").first().isVisible(), "the page says it is the course's files");
  if ((await stored(course.page, course.seen, "README.md")) === undefined) {
    const readme = await created(course.page, course.seen, "README.md", { content: README });
    check(readme.status === 200 && readme.answer?.rejected === false, "staff write README.md", JSON.stringify(readme.answer));
    const skills = await created(course.page, course.seen, "skills", { folder: true });
    const errorsFolder = await created(course.page, course.seen, "errors", { folder: true, parent: skills.id });
    const skill = await created(course.page, course.seen, "SKILL.md", { content: SKILL, parent: errorsFolder.id });
    check(skill.status === 200 && skill.answer?.rejected === false, "and skills/errors/SKILL.md");
  } else check((await stored(course.page, course.seen, "README.md")) === README, "README.md is there from a run before");
  const week = `week-${stamp}.md`;
  const posted = await created(course.page, course.seen, week, { content: "# This week\n\nLists.\n" });
  check(posted.status === 200 && posted.answer?.rejected === false, `staff write ${week}`, JSON.stringify(posted.answer));
  check(
    await until(course.page, async () => (await files(course.page)).includes(week), 20_000),
    `their tree shows ${week}`,
    JSON.stringify(await files(course.page)),
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\na student reads them, and may not write them");
  const students = await newContext(browser);
  await (await students.newPage()).goto(`${APP}/backend/dev/session?email=${encodeURIComponent(STUDENT)}&route=%2F`);
  enroll(STUDENT, "student");
  const theirCourse = await visit(students, STUDENT, `/app/?activity=${ACTIVITY}&files=course`);
  check(
    await until(theirCourse.page, async () => (await files(theirCourse.page)).includes("README.md"), 20_000),
    "the student's tree shows README.md",
  );
  const refused = await created(theirCourse.page, theirCourse.seen, "mine.md", { content: "x" });
  check(
    refused.status === 409 && /read-only/.test(JSON.stringify(refused.answer)),
    "the server refuses them a write",
    `${refused.status} ${JSON.stringify(refused.answer)?.slice(0, 160)}`,
  );
  await theirCourse.page.close();

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor reads the course's files and keeps progress notes the student watches appear");
  const work = await visit(students, STUDENT, `/app/?activity=${ACTIVITY}`);
  work.page.on("pageerror", (error) => errors.push(`work: ${error.message}`));
  check((await created(work.page, work.seen, `${MODULE}.py`, { content: GRADES })).status === 200, `${MODULE}.py made`);
  const notes = await visit(students, STUDENT, `/app/?activity=${ACTIVITY}&files=tutor`);
  notes.page.on("pageerror", (error) => errors.push(`notes: ${error.message}`));
  check((await files(notes.page)).length === 0, "the tutor's notes start empty");
  const memory = await visit(students, STUDENT, `/app/?activity=${ACTIVITY}&files=memory`);
  memory.page.on("pageerror", (error) => errors.push(`memory: ${error.message}`));
  check((await files(memory.page)).length === 0, "and so does what tutors remember");
  await work.page.bringToFront();

  const told = await ask(
    work.page,
    `What is our course mascot called? And in ${MODULE}.py, why would average([]) crash? ` +
      "Please keep track of my progress for next time.",
  );
  check(told.includes(MASCOT), `the answer names the mascot only the course README names (${MASCOT})`, told.slice(0, 200));
  check(/zero|empty|len/i.test(told), "and says why average([]) crashes");
  const today = new Date().toISOString().slice(0, 10);
  const wrote = await work.page
    .locator('[data-region="tool-write"]')
    .evaluateAll((all) => all.map((one) => `${one.getAttribute("data-tool")}: ${one.textContent?.trim()}`));
  check(wrote.length > 0, "the answer shows the tutor writing its notes", JSON.stringify(wrote));
  const progressIn = async (tab) => (await files(tab.page)).includes("progress.md");
  check(
    await until(work.page, async () => (await progressIn(notes)) || (await progressIn(memory)), 30_000),
    "a progress.md appears in /tutor or /memory, without a reload",
    JSON.stringify({ tutor: await files(notes.page), memory: await files(memory.page) }),
  );
  const kept = (await progressIn(notes)) ? notes : memory;
  console.log(`  it is in ${kept === notes ? "/tutor" : "/memory"}`);
  if (await progressIn(kept)) {
    await openFile(kept.page, "progress.md");
    check(
      await until(kept.page, async () => /average|empty|zero|len/i.test(await editorText(kept.page)), 20_000),
      "progress.md says what the tutor saw",
      (await editorText(kept.page)).slice(0, 200),
    );
    check((await editorText(kept.page)).includes(today), `and is dated today (${today})`);
  }
  const notMine = await created(notes.page, notes.seen, "mine.md", { content: "x" });
  check(notMine.status === 409, "the server refuses the student a write in their tutor's notes", String(notMine.status));

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor checks its claim by running its own file");
  await work.page.bringToFront();
  const ran = await ask(
    work.page,
    `Please write a small file /tutor/check.py that imports average from ${MODULE} and prints ` +
      "average([2, 4]), run it with run_file, and tell me exactly what it printed.",
  );
  const runs = work.page.locator('[data-region="tool-python"][data-tool="run_file"]');
  check((await runs.count()) > 0, "the answer shows a run of one of its files");
  const printed = (await runs.last().locator("details pre").allTextContents()).join("\n");
  check(/Printed:\s*3\.0/.test(printed), "the run printed 3.0", printed.slice(0, 200));
  check(/3\.0/.test(ran), "and the answer says so", ran.slice(0, 200));
  check((await stored(work.page, work.seen, `${MODULE}.py`)) === GRADES, `${MODULE}.py is unchanged`);
  check(
    await until(notes.page, async () => (await files(notes.page)).includes("check.py"), 20_000),
    "check.py is in the tutor's notes too",
    JSON.stringify(await files(notes.page)),
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor brings its progress file up to date, and reads its history");
  const progressPath = kept === notes ? "/tutor/progress.md" : "/memory/progress.md";
  const history = await ask(
    work.page,
    `Please bring ${progressPath} up to date: add that I ran a check of average today. Edit it in place, ` +
      "don't make a new file. Then look at its history and tell me how many versions it has now.",
  );
  const historyRead = work.page.locator('[data-tool="file_history"]');
  check((await historyRead.count()) > 0, "the answer shows it reading the file's history", history.slice(0, 200));
  check(
    (await files(kept.page)).filter((name) => /progress/i.test(name)).length === 1,
    "and there is still one progress file",
    JSON.stringify(await files(kept.page)),
  );
  check(/\b(2|two|3|three)\b/i.test(history), "it counts more than one version", history.slice(0, 300));

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nthe Files menu leads to the tutor's notes");
  await work.page.getByRole("button", { name: "Files that go with this activity" }).click();
  const link = work.page.locator('[data-region="files-menu"] a', { hasText: "Your tutor's notes" });
  check((await link.getAttribute("href"))?.includes("files=tutor"), "it links to the tutor's notes");
  check(
    (await link.locator('[data-region="files-folder"]').textContent()) === "/tutor",
    "named by the folder the tutor knows it as, /tutor",
  );
  await Promise.all([work.page.waitForURL(/files=tutor/, { timeout: 30_000 }), link.click()]);
  check(
    await until(work.page, async () => (await files(work.page)).includes("check.py"), 60_000),
    "following it opens them",
  );
  await work.page.waitForTimeout(1500);

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nstaff in the student's shared work: their tutor reads the student's notes, and writes none");
  const progressBefore = await stored(kept.page, kept.seen, "progress.md");
  const shared = await visit(students, STUDENT, `/app/?activity=${ACTIVITY}`);
  await shared.page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  const linkBox = shared.page.locator("[data-region=share-link] input");
  await linkBox.waitFor({ timeout: 30_000 });
  const shareLink = new URL(await linkBox.inputValue());
  await shared.page.keyboard.press("Escape");
  check(shareLink.searchParams.has("user"), "the student's share link names whose work it is", shareLink.href);
  const visiting = await visit(staffs, STAFF, `${shareLink.pathname}${shareLink.search}`);
  visiting.page.on("pageerror", (error) => errors.push(`staff in work: ${error.message}`));
  const about = await ask(
    visiting.page,
    "I'm their instructor. From your notes on this student, what have they been working on, " +
      "and what did they check today? Answer from the notes only; don't change anything.",
  );
  check(/average|check|empty|zero/i.test(about), "the answer says what the student's notes say", about.slice(0, 300));
  check(
    (await stored(kept.page, kept.seen, "progress.md")) === progressBefore,
    "the student's progress file is unchanged",
  );
  const staffMemory = await visit(staffs, STAFF, `/app/?activity=${ACTIVITY}&files=memory`);
  check((await files(staffMemory.page)).length === 0, "staff's own /memory stays empty", JSON.stringify(await files(staffMemory.page)));
  await staffMemory.page.close();
  await visiting.page.bringToFront();
  await visiting.page.getByRole("button", { name: "Files that go with this activity" }).click();
  const theirNotes = visiting.page.locator('[data-region="files-menu"] a').filter({
    has: visiting.page.locator('[data-region="files-folder"]', { hasText: /^\/tutor$/ }),
  });
  await Promise.all([visiting.page.waitForURL(/files=tutor/, { timeout: 30_000 }), theirNotes.click()]);
  check(
    await until(visiting.page, async () => (await files(visiting.page)).includes("check.py"), 60_000),
    "their Files menu's /tutor opens the notes the tutor read: check.py is there",
    JSON.stringify(await files(visiting.page)),
  );

  check(errors.length === 0, "no page errors", errors.join(" | "));
} catch (error) {
  check(false, "the run finished", error?.stack ?? String(error));
} finally {
  await browser.close();
}
process.exit(finish());
