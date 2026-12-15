/**
 * The admin's CloneCourseEvent panel, end to end.
 *
 *   node browser/admin-clone.mjs
 *
 * Signs in as the seeded admin, copies the seeded Python activity under a new
 * name, checks that the same name is then refused, copies the C++ one into a
 * course chosen explicitly, and opens the Python copy as a new student, whose
 * starter file must be the original's. Each run adds two activities to the
 * seeded course, named with the time of the run.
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

// An option by its whole text: earlier runs' copies start with the original's name.
const exactly = (text) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
const option = (select, text) => select.locator("option", { hasText: exactly(text) });
const browser = await launch();
try {
  const admin = await newContext(browser);
  const page = await admin.newPage();
  page.on("pageerror", (e) => console.log("  pageerror:", e.message));
  await page.goto(
    `${APP}/backend/dev/session?email=${encodeURIComponent("admin@example.edu")}&route=${encodeURIComponent("/admin?panel=CloneCourseEvent")}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  const panel = page.locator("section").first();
  const selects = panel.locator("select");
  await option(selects.nth(1), "Intro to Programming").waitFor({ state: "attached", timeout: 60_000 });
  check("the panel is listed and opens", (await selects.nth(0).inputValue()) === "CloneCourseEvent");

  await selects.nth(1).selectOption({ label: "Intro to Programming" });
  await option(selects.nth(2), "Week 1: Hello, Python").waitFor({ state: "attached", timeout: 30_000 });
  await selects.nth(2).selectOption({ label: "Week 1: Hello, Python" });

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
  await panel.getByRole("button", { name: "Execute" }).click();
  await page.waitForFunction((n) => JSON.parse(localStorage.getItem("admin-history") ?? "[]").length > n, before, { timeout: 30_000 });
  const entry = (await history()).at(-1);
  check("the history shows the clone", entry.title === `Clone Course Event -- ${name}`, entry.title);
  check("one starter file copied", entry.content?.starter_files === 1, JSON.stringify(entry.content));
  const slug = entry.content?.slug;
  check("the copy has its own slug", typeof slug === "string" && slug.startsWith("week-1-hello-python-copy-"), slug);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/clone-panel.png` });

  // the same name again, in the same course: refused, and nothing added
  const count = (await history()).length;
  await panel.getByRole("button", { name: "Execute" }).click();
  const refused = await panel.locator(".alert-error").waitFor({ state: "visible", timeout: 15_000 }).then(() => true, () => false);
  check("the same name again is refused", refused, refused ? await panel.locator(".alert-error").innerText() : "");
  check("and nothing was added to the history", (await history()).length === count);

  // into a course chosen explicitly (the same one, under another name)
  await page.reload({ waitUntil: "domcontentloaded" });
  await option(selects.nth(1), "Intro to Programming").waitFor({ state: "attached", timeout: 60_000 });
  await selects.nth(1).selectOption({ label: "Intro to Programming" });
  await option(selects.nth(2), "Week 1: Hello, C++").waitFor({ state: "attached", timeout: 30_000 });
  await selects.nth(2).selectOption({ label: "Week 1: Hello, C++" });
  await panel.getByLabel("Into another course").check();
  await selects.nth(3).waitFor({ state: "visible", timeout: 30_000 });
  await option(selects.nth(3), "Intro to Programming").waitFor({ state: "attached", timeout: 30_000 });
  await selects.nth(3).selectOption({ label: "Intro to Programming" });
  const cppName = `Week 1: Hello, C++ (copy ${stamp})`;
  await nameInput.fill(cppName);
  const n2 = (await history()).length;
  await panel.getByRole("button", { name: "Execute" }).click();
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
