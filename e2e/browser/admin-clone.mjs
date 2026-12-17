/**
 * The admin's CloneCourseEvent panel, end to end.
 *
 *   node browser/admin-clone.mjs
 *
 * Signs in as the seeded admin and finds the seeded Python activity by typing
 * part of its name. It copies it under a new name, checks that the same name
 * is then refused, copies the C++ one into a course chosen explicitly, and
 * opens the Python copy as a new student, whose starter file must be the
 * original's. Each run adds two activities to the seeded course, named with
 * the time of the run.
 *
 * Options, all environment:
 *   SHOTS     a folder for screenshots   (default: none)
 */
import { launch, newContext, enroll, enter, openFile, editorText, APP } from "./agent.mjs";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const stamp = Date.now().toString(36);

// The admin's pickers are comboboxes: type, then click the option whose whole
// text is wanted (earlier runs' copies have every word of the original's name).
const pick = async (page, box, text) => {
  await box.click();
  await box.fill(text);
  await page.getByRole("option", { name: text, exact: true }).click({ timeout: 30_000 });
};
// The pickers' own options: the release's zone <select> has options too.
const shownOptions = (page) => page.locator('[role="listbox"] [role="option"]').allInnerTexts();
const browser = await launch();
try {
  const admin = await newContext(browser);
  const page = await admin.newPage();
  page.on("pageerror", (e) => console.log("  pageerror:", e.message));
  await page.goto(
    `${APP}/backend/dev/session?email=${encodeURIComponent("admin@example.edu")}&route=${encodeURIComponent("/admin?panel=CloneCourseEvent")}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  const panel = page.getByRole("region", { name: "Panels" });
  // The pickers' search boxes; the release's time zone is a native <select>,
  // which is a combobox to the accessibility tree too.
  const boxes = panel.locator('input[role="combobox"]');
  await boxes.nth(0).waitFor({ timeout: 60_000 });
  check(
    "the panel is listed and opens",
    (await panel.locator('[data-panel="CloneCourseEvent"][aria-current="true"]').count()) === 1 &&
      (await panel.locator('[data-region="panel-heading"] h2').textContent())?.trim() === "Copy an activity",
  );

  await pick(page, boxes.nth(0), "Intro to Programming");
  await boxes.nth(1).waitFor({ timeout: 30_000 });
  await boxes.nth(1).click();
  await boxes.nth(1).fill("hello PYTHON");
  const narrowed = await shownOptions(page);
  check(
    "typing narrows the course events",
    narrowed.length > 0 && narrowed.every((text) => /hello/i.test(text) && /python/i.test(text)) && !narrowed.some((text) => text.includes("C++")),
    JSON.stringify(narrowed.slice(0, 3)),
  );
  await page.getByRole("option", { name: "Week 1: Hello, Python", exact: true }).click();

  const nameInput = panel.getByLabel("Name", { exact: true });
  await page.waitForFunction(
    (el) => el.value === "Week 1: Hello, Python",
    await nameInput.elementHandle(),
    { timeout: 15_000 },
  ).catch(() => {});
  check("the name starts as the original's", (await nameInput.inputValue()) === "Week 1: Hello, Python", await nameInput.inputValue());

  const history = () =>
    page.evaluate(() => JSON.parse(localStorage.getItem("admin-history") ?? "[]"));
  const before = (await history()).length;

  const name = `Week 1: Hello, Python (copy ${stamp})`;
  await nameInput.fill(name);
  await panel.getByRole("button", { name: "Copy", exact: true }).click();
  await page.waitForFunction((n) => JSON.parse(localStorage.getItem("admin-history") ?? "[]").length > n, before, { timeout: 30_000 });
  const entry = (await history()).at(-1);
  check("the history shows the clone", entry.title === `Clone Course Event -- ${name}`, entry.title);
  check("one starter file copied", entry.content?.starter_files === 1, JSON.stringify(entry.content));
  const slug = entry.content?.slug;
  check("the copy has its own slug", typeof slug === "string" && slug.startsWith("week-1-hello-python-copy-"), slug);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/clone-panel.png` });

  // the same name again, in the same course: refused, and nothing added
  const count = (await history()).length;
  await panel.getByRole("button", { name: "Copy", exact: true }).click();
  const refused = await panel.locator(".alert-error").waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
  check("the same name again is refused", refused, refused ? await panel.locator(".alert-error").innerText() : "");
  check("and nothing was added to the history", (await history()).length === count);

  // into a course chosen explicitly (the same one, under another name)
  await page.reload({ waitUntil: "domcontentloaded" });
  await boxes.nth(0).waitFor({ timeout: 60_000 });
  await pick(page, boxes.nth(0), "Intro to Programming");
  await boxes.nth(1).waitFor({ timeout: 30_000 });
  await pick(page, boxes.nth(1), "Week 1: Hello, C++");
  await panel.getByLabel("Into another course").check();
  await boxes.nth(2).waitFor({ timeout: 30_000 });
  await pick(page, boxes.nth(2), "Intro to Programming");
  const cppName = `Week 1: Hello, C++ (copy ${stamp})`;
  await nameInput.fill(cppName);
  const n2 = (await history()).length;
  await panel.getByRole("button", { name: "Copy", exact: true }).click();
  await page.waitForFunction((n) => JSON.parse(localStorage.getItem("admin-history") ?? "[]").length > n, n2, { timeout: 30_000 });
  const cpp = (await history()).at(-1);
  check("a course chosen explicitly works too", cpp.title === `Clone Course Event -- ${cppName}` && cpp.content?.starter_files === 1, JSON.stringify(cpp.content));

  // a new student opens the copy, and the original, and finds the same starter
  const email = `clone-check-${stamp}@example.edu`;
  enroll(email);
  const student = await newContext(browser);
  const original = await enter(student, { email, activity: "week-1-python" });
  await openFile(original, "main.py");
  const originalText = await editorText(original);
  const copied = await enter(student, { email, activity: slug });
  await openFile(copied, "main.py");
  const copiedText = await editorText(copied);
  check("the copy opens with the original's starter file", copiedText.length > 0 && copiedText === originalText, JSON.stringify(copiedText.slice(0, 60)));
  if (process.env.SHOTS) await copied.screenshot({ path: `${process.env.SHOTS}/clone-workspace.png` });
} catch (e) {
  check("no exception", false, e.message.split("\n")[0]);
} finally {
  await browser.close();
}
const failed = results.filter((ok) => !ok).length;
console.log(failed ? `${failed} FAILED of ${results.length}` : `all ${results.length} ok`);
process.exit(failed ? 1 : 0);
