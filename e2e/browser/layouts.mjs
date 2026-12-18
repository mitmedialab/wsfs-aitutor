/**
 * An activity's layout says what a student sees: everything, one file
 * beside the tutor, or the tutor alone. Somebody the tutor doesn't answer
 * sees the same without the tutor.
 *
 *   node browser/layouts.mjs
 *
 * Signs in as the seeded admin, makes a new activity in the seeded course
 * with two starter files, `main.py` with `INSTRUCTIONS.md` shown above it
 * (its `metadata`), and sets its layout through the admin route, which
 * writes it into the activity's `settings.json`
 * (`backend/routes/settings_files.py`). A new student then opens it:
 *
 *   full           the explorer, the open files and the tutor, whose empty
 *                  chat says the defaults ("Ask the tutor"); `main.py`,
 *                  opened, has the instructions' text above it, and
 *                  `notes.md` has nothing;
 *   file_and_chat  `main.py` open beside the tutor, the instructions' text
 *                  above it, and no explorer;
 *   chat           the tutor alone, saying what the activity's settings
 *                  set (`tutor.chat_title` and the rest).
 *
 * The student also makes a guest link, and a browser with no account opens
 * it: the guest has no tutor at all, and the files take the room it would
 * have had. Under `file_and_chat` they see `main.py` alone; under `chat`,
 * the explorer and the files.
 *
 * Also that a layout naming a file that is not a starter file is refused,
 * and changes nothing. Each run adds an activity to the seeded course, named
 * with the time of the run.
 *
 * Options, all environment:
 *   SHOTS     a folder for screenshots   (default: none)
 *   VIDEO     a folder for videos        (default: none; see `agent.mjs`)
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

/** What `INSTRUCTIONS.md` says, which the student sees above `main.py`. */
const INSTRUCTIONS = "# Count to ten\n\nPrint the numbers from 1 to 10, one per line.\n";

/**
 * The panel above the file on screen (`ProblemHeader.svelte`): its text,
 * and whether it sits above the editor. Null when none is on screen.
 */
const problemShown = (page) =>
  page.evaluate(() => {
    const visible = (element) => {
      if (!element) return false;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && (element === hit || element.contains(hit));
    };
    const header = [...document.querySelectorAll('[data-region="problem-header"]')].find(visible);
    if (!header) return null;
    const editor = [...document.querySelectorAll(".monaco-editor")].find(visible);
    const body = header.querySelector('[data-region="problem-header-body"]');
    return {
      text: (body?.textContent ?? "").replace(/\s+/g, " ").trim(),
      above: editor !== undefined && header.getBoundingClientRect().bottom <= editor.getBoundingClientRect().top + 1,
    };
  });

/** Whether each part of the workspace is on screen. */
const shown = (page) =>
  page.evaluate(() => {
    /*
     * On screen, not merely sized: a hidden grid panel keeps its element
     * and its box, so what counts is whether the point at its middle is
     * really the element (or inside it).
     */
    const visible = (element) => {
      if (!element) return false;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return false;
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit !== null && (element === hit || element.contains(hit));
    };
    const tutor = [...document.querySelectorAll('[data-region="assistant"] textarea')].find(visible);
    const shell = document.querySelector('[data-region="shell"]')?.getBoundingClientRect();
    const documents = [...document.querySelectorAll('[data-region="documents"]')].find(visible)?.getBoundingClientRect();
    return {
      explorer: visible(document.querySelector("file-tree-container")),
      editor: [...document.querySelectorAll(".monaco-editor")].some(visible),
      tutor: tutor !== undefined,
      /* Any of the tutor's panel at all, drawn or not. */
      assistant: document.querySelector('[data-region="assistant"]') !== null,
      /* How much of the page's width the tutor's box takes. */
      tutorShare: tutor ? Math.round((tutor.getBoundingClientRect().width / window.innerWidth) * 100) / 100 : 0,
      /* Whether the files reach the workspace's right edge: no gap where a tutor would be. */
      filesToTheEdge: shell !== undefined && documents !== undefined && Math.abs(shell.right - documents.right) < 4,
      /* What the empty chat says. */
      title: document.querySelector('[data-region="chat-empty"] h3')?.textContent?.trim() ?? null,
      description: document.querySelector('[data-region="chat-empty"] p')?.textContent?.trim() ?? null,
      placeholder: tutor?.getAttribute("placeholder") ?? null,
    };
  });

const stamp = Date.now().toString(36);
const browser = await launch();
try {
  const admin = await (await newContext(browser)).newPage();
  await admin.goto(`${APP}/backend/dev/session?email=${encodeURIComponent("admin@example.edu")}&route=${encodeURIComponent("/admin")}`, {
    waitUntil: "networkidle",
    timeout: 90_000,
  });
  const courses = await api(admin, "GET", "/admin/course/list");
  const course = courses.body?.courses?.find((one) => one.name === "Intro to Programming");
  check("the seeded course is there", course !== undefined, JSON.stringify(courses).slice(0, 120));

  const made = await api(admin, "POST", "/admin/activity/create", {
    course_id: course.id,
    name: `Layouts ${stamp}`,
    chat_endpoint: "",
    release_local: new Date(Date.now() - 60_000).toISOString().slice(0, 16),
    time_zone: "UTC",
  });
  check("a new activity", made.status === 200 && made.body?.slug, JSON.stringify(made));
  // All three are written into the activity's files; then its settings
  // name two of them, with the third shown above `main.py`.
  const placed = await api(admin, "POST", "/admin/fs/starter_files", {
    activity_id: made.body.id,
    starter_files: {
      "main.py": { content: 'print("one file")\n' },
      "notes.md": { content: "# Notes\n" },
      "INSTRUCTIONS.md": { content: INSTRUCTIONS },
    },
  });
  check("its files are written", placed.status === 200, JSON.stringify(placed));
  const written = (await api(admin, "GET", `/admin/workspace/config?activity_id=${made.body.id}`)).body;
  const named = await api(admin, "POST", "/admin/workspace/config", {
    activity_id: made.body.id,
    config: {
      ...written,
      starter_files: [{ path: "/activity/main.py", metadata: "/activity/INSTRUCTIONS.md" }, { path: "/activity/notes.md" }],
    },
  });
  check(
    "its starter files are main.py, with INSTRUCTIONS.md shown above it, and notes.md",
    named.status === 200 && named.body?.starter_files?.[0]?.metadata === "/activity/INSTRUCTIONS.md",
    JSON.stringify(named).slice(0, 300),
  );

  const layout = async (kind, file = null, tutor = {}) => {
    const config = (await api(admin, "GET", `/admin/workspace/config?activity_id=${made.body.id}`)).body;
    return api(admin, "POST", "/admin/workspace/config", {
      activity_id: made.body.id,
      config: { ...config, guest_links: true, layout: kind, layout_file: file, tutor: { ...config.tutor, ...tutor } },
    });
  };
  const said = {
    chat_title: `Ask about layouts ${stamp}`,
    chat_description: "Only the tutor, here.",
    chat_placeholder: "Your question for the tutor…",
  };

  const email = `layouts-${stamp}@example.edu`;
  enroll(email);
  const student = await enter(await newContext(browser), { email, activity: made.body.slug });
  await student.waitForTimeout(3_000);
  const full = await shown(student);
  check("full: the explorer and the tutor", full.explorer && full.tutor, JSON.stringify(full));
  check(
    "full: the empty chat says the defaults",
    full.title === "Ask the tutor" &&
      full.description === "It can read your files in this activity." &&
      full.placeholder === "Ask a question…",
    JSON.stringify(full),
  );
  await student.getByRole("treeitem", { name: "main.py", exact: true }).waitFor({ timeout: 60_000 }).catch(() => undefined);
  const tree = await student.evaluate(() =>
    [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].map((row) =>
      row.getAttribute("aria-label"),
    ),
  );
  check(
    "full: the student is given main.py and notes.md, and not INSTRUCTIONS.md",
    tree.includes("main.py") && tree.includes("notes.md") && !tree.includes("INSTRUCTIONS.md"),
    JSON.stringify(tree),
  );

  // notes.md first, while nothing else is open: no file beside it can be
  // the one with the panel.
  await student.getByRole("treeitem", { name: "notes.md", exact: true }).click({ timeout: 30_000 });
  await student.waitForSelector(".monaco-editor", { timeout: 60_000 }).catch(() => undefined);
  await student.waitForTimeout(2_000);
  const aboveNotes = await problemShown(student);
  check("full: notes.md, with no metadata, has nothing above it", aboveNotes === null, JSON.stringify(aboveNotes));

  await student.getByRole("treeitem", { name: "main.py", exact: true }).click({ timeout: 30_000 });
  await student.waitForSelector('[data-region="problem-header"]', { timeout: 60_000 }).catch(() => undefined);
  await student.waitForTimeout(1_500);
  const aboveMain = await problemShown(student);
  check(
    "full: main.py opened has the instructions' text above it",
    aboveMain?.text.includes("Print the numbers from 1 to 10") && aboveMain.above,
    JSON.stringify(aboveMain),
  );
  if (process.env.SHOTS) await student.screenshot({ path: `${process.env.SHOTS}/layout-full.png` });

  const notAStarter = await layout("file_and_chat", "/activity/settings.json");
  check(
    "a layout showing a file that is not a starter file is refused, saying where",
    notAStarter.status === 422 && notAStarter.body?.detail?.some?.((problem) => problem.where === "/layout_file"),
    JSON.stringify(notAStarter).slice(0, 200),
  );

  const oneFile = await layout("file_and_chat", "/activity/main.py");
  check("the layout is set to one file beside the tutor", oneFile.status === 200 && oneFile.body?.layout === "file_and_chat", JSON.stringify(oneFile).slice(0, 200));
  await student.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
  await student.waitForSelector(".monaco-editor", { timeout: 120_000 });
  await student.waitForTimeout(3_000);
  const single = await shown(student);
  check("file_and_chat: the file and the tutor, and no explorer", !single.explorer && single.editor && single.tutor, JSON.stringify(single));
  const tab = await student.getByText("main.py", { exact: true }).first().isVisible().catch(() => false);
  check("the file shown is main.py", tab);
  const aboveTheOne = await problemShown(student);
  check(
    "file_and_chat: the instructions' text is above main.py",
    aboveTheOne?.text.includes("Print the numbers from 1 to 10") && aboveTheOne.above,
    JSON.stringify(aboveTheOne),
  );
  if (process.env.SHOTS) await student.screenshot({ path: `${process.env.SHOTS}/layout-file-and-chat.png` });

  // A guest, by the student's guest link: no tutor, so the one file alone.
  const theirs = await api(student, "GET", `/workspace/default?slug_or_activity_id=${made.body.slug}`);
  const link = await api(student, "POST", "/workspace/guest-link", { workspace_id: theirs.body?.workspace_id });
  check("the student makes a guest link", link.status === 200 && typeof link.body?.secret === "string", JSON.stringify(link).slice(0, 200));
  const guest = await (await newContext(browser)).newPage();
  const landed = { body: undefined };
  guest.on("response", async (response) => {
    if (/\/workspace\/default\/owner\?/.test(response.url())) landed.body = await response.json().catch(() => undefined);
  });
  await guest.goto(`${APP}/app/guest/#${link.body?.secret}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await guest.waitForSelector(".monaco-editor", { timeout: 120_000 });
  await guest.waitForTimeout(3_000);
  check(
    "the guest's load says they have no tutor, and the one file alone",
    landed.body?.tutor === false && landed.body?.layout === "file" && landed.body?.layout_file === "main.py",
    JSON.stringify({ tutor: landed.body?.tutor, layout: landed.body?.layout, file: landed.body?.layout_file }),
  );
  const alone = await shown(guest);
  check(
    "file_and_chat, for a guest: main.py alone, to the page's edge, and no tutor",
    !alone.explorer && alone.editor && !alone.assistant && alone.filesToTheEdge,
    JSON.stringify(alone),
  );
  if (process.env.SHOTS) await guest.screenshot({ path: `${process.env.SHOTS}/layout-file-guest.png` });

  const chatOnly = await layout("chat", null, said);
  check("the layout is set to the tutor alone", chatOnly.status === 200 && chatOnly.body?.layout === "chat", JSON.stringify(chatOnly).slice(0, 200));
  await student.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
  await student.waitForFunction(() => [...document.querySelectorAll("textarea")].some((t) => t.getBoundingClientRect().width > 0), undefined, {
    timeout: 120_000,
  });
  await student.waitForTimeout(3_000);
  const chat = await shown(student);
  check("chat: the tutor alone", !chat.explorer && !chat.editor && chat.tutor, JSON.stringify(chat));
  check("chat: the tutor takes the page's width", chat.tutorShare > 0.8, JSON.stringify(chat));
  check(
    "chat: the empty chat says what the activity's settings say",
    chat.title === said.chat_title && chat.description === said.chat_description && chat.placeholder === said.chat_placeholder,
    JSON.stringify(chat),
  );
  if (process.env.SHOTS) await student.screenshot({ path: `${process.env.SHOTS}/layout-chat.png` });

  await guest.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
  await guest.waitForSelector("file-tree-container", { timeout: 120_000 });
  await guest.waitForTimeout(3_000);
  const instead = await shown(guest);
  check(
    "chat, for a guest: the explorer and the files, to the page's edge, and no tutor",
    instead.explorer && !instead.assistant && instead.filesToTheEdge,
    JSON.stringify(instead),
  );
  if (process.env.SHOTS) await guest.screenshot({ path: `${process.env.SHOTS}/layout-full-guest.png` });

  const settings = await api(admin, "GET", `/admin/workspace/config?activity_id=${made.body.id}`);
  check(
    "what the route set is what the settings hold",
    settings.body?.layout === "chat" && settings.body?.tutor?.chat_title === said.chat_title,
    JSON.stringify(settings.body),
  );

  // The layout is the student's work only: the activity's own files, under
  // the same `chat`, still open whole for the people editing them.
  await admin.goto(`${APP}/app/?activity=${made.body.slug}&files=activity`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await admin.waitForSelector("file-tree-container", { timeout: 120_000 });
  await admin.waitForTimeout(3_000);
  const own = await shown(admin);
  check("the activity's files open whole under any layout", own.explorer && own.tutor, JSON.stringify(own));
  if (process.env.SHOTS) await admin.screenshot({ path: `${process.env.SHOTS}/layout-activity-files.png` });
} catch (e) {
  check("no exception", false, e.message.split("\n")[0]);
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED of ${results.length}` : `all ${results.length} ok`);
process.exit(failed ? 1 : 0);
