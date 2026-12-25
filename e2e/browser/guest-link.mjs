/**
 * A guest link, for real: somebody with no account works in a student's
 * workspace and joins its call from the URL alone. See FILESYSTEMS.md,
 * "Sharing".
 *
 *   1. staff allow guest links in the activity (`/admin/workspace/config`,
 *      which writes its settings.json)
 *   2. the student makes a guest link in the Share panel
 *   3. a browser with no session opens it: it lands in the workspace, the
 *      secret is gone from the address bar, the account says "Guest", and
 *      the student's file is there. There is no tutor: the load says so
 *      (`tutor: false`), and the page has no chat panel, where the student's
 *      has one
 *   4. the guest types into the file, and the student's copy on the server
 *      has it
 *   5. the guest reaches nothing else: the course's activities, the
 *      course's files, the admin routes
 *   6. when calls are configured: the student and the guest join the call,
 *      and each sees the other
 *   7. the student turns the link off, and the guest's next request is
 *      refused
 *
 * Staff's setting is put back as it was at the end.
 *
 *   node e2e/browser/guest-link.mjs
 */
import { execFileSync } from "node:child_process";
import { APP, files, launch, newContext, openFile } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";

const ACTIVITY = "week-1-python";
const stamp = Date.now().toString(36);
const STAFF = `guest-staff-${stamp}@example.edu`;
const STUDENT = `guest-owner-${stamp}@example.edu`;
const FILE = `together_${stamp}.py`;
const TYPED = `# typed by the guest ${stamp}`;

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

/** An id as a client mints one: a UUIDv7, which the server checks. */
const uuid7 = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const ms = BigInt(Date.now());
  for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/** A fetch from inside `page`, with the token it uses: status and body. */
const call = (page, seen, method, path, body) =>
  page.evaluate(
    async ({ method, path, body, authorization }) => {
      const response = await fetch(`/backend${path}`, {
        method,
        headers: { authorization, ...(body ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
    { method, path, body, authorization: seen.authorization },
  );

/** What the server holds for a file at the top of the workspace, as `seen` may read it. */
const stored = async (page, seen, name) => {
  const tree = await call(page, seen, "POST", `/wsfs/workspaces/${seen.workspace}/initialize`, { outbox: [] });
  if (tree.status !== 200) return { status: tree.status };
  const entry = tree.body.entries.find((one) => one.name === name);
  if (!entry) return { status: 200, text: undefined };
  const held = await call(page, seen, "GET", `/wsfs/workspaces/${seen.workspace}/entries/${entry.id}/content`);
  return { status: held.status, text: held.body?.content };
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
  check(await until(page, async () => seen.workspace && seen.authorization, 60_000), `${route} opened as ${email}`);
  return { page, seen };
};

const panelOf = (page) => page.locator("[data-call-panel]");
const callButton = (page) => page.locator('button[aria-label="Call"], button[aria-label^="In a call"]');
const joinCall = async (page, name) => {
  await callButton(page).first().click();
  const panel = panelOf(page);
  await panel.waitFor({ timeout: 10_000 });
  await panel.locator("input").fill(name);
  await panel.getByRole("button", { name: "Join" }).click();
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    const alert = await panel.locator('[role="alert"]').textContent().catch(() => null);
    if (alert) return { failed: alert };
    if ((await panel.locator("video-player-container").count()) > 0) return { joined: true };
    await page.waitForTimeout(250);
  }
  return { timeout: true };
};
const people = (page) =>
  panelOf(page)
    .locator("[data-person]")
    .evaluateAll((all) => all.map((one) => one.getAttribute("data-person")));

const browser = await launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const errors = [];
let restore;
try {
  enroll(STAFF, "instructor");
  enroll(STUDENT, "student");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nstaff allow guest links in the activity");
  const staff = await visit(await newContext(browser), STAFF, `/app/?activity=${ACTIVITY}`);
  const courses = await call(staff.page, staff.seen, "GET", "/activity/all");
  const event = courses.body?.courses
    ?.flatMap((course) => course.activities ?? [])
    .find((one) => one.slug === ACTIVITY);
  check(event !== undefined, `the activity ${ACTIVITY} is listed`, JSON.stringify(courses.body).slice(0, 200));
  const before = await call(staff.page, staff.seen, "GET", `/admin/workspace/config?activity_id=${event.id}`);
  restore = { page: staff.page, seen: staff.seen, id: event.id, config: before.body };
  const allowed = await call(staff.page, staff.seen, "POST", "/admin/workspace/config", {
    activity_id: event.id,
    config: { ...before.body, guest_links: true },
  });
  check(allowed.status === 200 && allowed.body?.guest_links === true, "guest links are on", String(allowed.status));

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nthe student makes a guest link");
  const owner = await visit(await newContext(browser), STUDENT, `/app/?activity=${ACTIVITY}`);
  owner.page.on("pageerror", (error) => errors.push(`owner: ${error.message}`));
  const made = await call(owner.page, owner.seen, "POST", `/wsfs/workspaces/${owner.seen.workspace}/transactions`, {
    op: "create",
    transaction: uuid7(),
    id: uuid7(),
    type: "file",
    name: FILE,
    parent: null,
    content: { type: "text", content: "print('hello')\n" },
  });
  check(made.status === 200, `${FILE} made`, JSON.stringify(made.body));
  await owner.page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  const section = owner.page.locator('[data-region="guest-link"]');
  check(await until(owner.page, async () => (await section.count()) > 0, 20_000), "the Share panel offers a guest link");
  await section.getByRole("button", { name: "Make a guest link" }).click();
  const input = owner.page.locator('[data-region="guest-link-url"] input');
  check(await until(owner.page, async () => (await input.count()) > 0, 20_000), "a link is made");
  const url = await input.inputValue();
  check(/\/app\/guest\/#.{20,}/.test(url), "it carries its secret in the fragment", url.replace(/#.*/, "#…"));

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nsomebody with no account opens it");
  const guestContext = await newContext(browser);
  const guestPage = await guestContext.newPage();
  guestPage.on("pageerror", (error) => errors.push(`guest: ${error.message}`));
  const guest = { page: guestPage, seen: watch(guestPage) };
  const landing = { body: undefined };
  guestPage.on("response", async (response) => {
    if (/\/workspace\/default\/owner\?/.test(response.url())) landing.body = await response.json().catch(() => undefined);
  });
  await guestPage.goto(url.replace(/^https?:\/\/[^/]+/, APP), { waitUntil: "domcontentloaded", timeout: 90_000 });
  const landed = await until(guestPage, async () => (await guestPage.locator("file-tree-container").count()) > 0, 60_000);
  check(landed, "they land in the workspace", (await guestPage.locator("main, body").first().innerText().catch(() => "")).slice(0, 200));
  check(await until(guestPage, async () => guest.seen.workspace === owner.seen.workspace, 60_000), "the student's own workspace");
  check(!guestPage.url().includes("#"), "the secret is gone from the address bar", guestPage.url().replace(/#.*/, "#…"));
  check(
    await until(guestPage, async () => (await files(guestPage)).includes(FILE), 30_000),
    `${FILE} is in their tree`,
    JSON.stringify(await files(guestPage)),
  );
  await guestPage.locator('[data-region="account"]').first().click();
  check(
    await until(guestPage, async () => (await guestPage.locator('[data-region="account-email"]').first().textContent().catch(() => ""))?.trim() === "Guest", 10_000),
    "the account menu calls them a guest, not by a made-up email",
    await guestPage.locator('[data-region="account-email"]').first().textContent().catch(() => "(no menu)"),
  );
  await guestPage.keyboard.press("Escape");
  // The tutor answers the course's own people, and the guest is told so up
  // front: no chat, no "Edits on" switch, no thinking control.
  check(
    await until(guestPage, async () => landing.body !== undefined, 10_000) && landing.body?.tutor === false,
    "the guest's load says they have no tutor",
    JSON.stringify({ tutor: landing.body?.tutor, layout: landing.body?.layout }),
  );
  check(
    (await guestPage.locator('[data-region="assistant"]').count()) === 0,
    "the guest's page has no tutor panel",
    await guestPage.locator('[data-region="assistant"]').first().innerText().catch(() => ""),
  );
  check(
    (await owner.page.locator('[data-region="assistant"] textarea').count()) > 0,
    "the student's page has the tutor",
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nthe guest types into the file");
  await openFile(guestPage, FILE);
  await guestPage.locator(".monaco-editor .view-lines").first().click();
  await guestPage.keyboard.press("Control+End");
  await guestPage.keyboard.press("Enter");
  await guestPage.keyboard.insertText(TYPED);
  check(
    await until(owner.page, async () => ((await stored(owner.page, owner.seen, FILE)).text ?? "").includes(TYPED), 30_000),
    "the student's file on the server has what they typed",
    (await stored(owner.page, owner.seen, FILE)).text,
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nthe guest reaches nothing else");
  const theirCourses = await call(guestPage, guest.seen, "GET", "/activity/all");
  check(
    theirCourses.status !== 200 || (theirCourses.body?.courses ?? []).length === 0,
    "no course's activities",
    `${theirCourses.status} ${JSON.stringify(theirCourses.body).slice(0, 120)}`,
  );
  const config = await call(guestPage, guest.seen, "GET", `/admin/workspace/config?activity_id=${event.id}`);
  check(config.status === 401 || config.status === 403, "no admin route", String(config.status));
  const courseFiles = await call(guestPage, guest.seen, "GET", `/workspace/default?activity=${ACTIVITY}&files=course`);
  check(courseFiles.status >= 400, "no course files", String(courseFiles.status));

  // ── 6 ───────────────────────────────────────────────────────────────────
  const { available } = await guestPage.evaluate(() => fetch("/backend/call/available").then((answer) => answer.json()).catch(() => ({})));
  if (available) {
    console.log("\nthe student and the guest join the call");
    const [a, b] = await Promise.all([joinCall(owner.page, "Ada"), joinCall(guestPage, "Visitor")]);
    check(a.joined === true, "the student joins", JSON.stringify(a));
    check(b.joined === true, "the guest joins", JSON.stringify(b));
    if (a.joined && b.joined) {
      check(
        await until(guestPage, async () => {
          const seen = await people(guestPage);
          return seen.includes("Ada") && seen.includes("Visitor");
        }, 45_000),
        "the guest's call lists them both",
        JSON.stringify(await people(guestPage)),
      );
    }
    for (const page of [owner.page, guestPage]) {
      await panelOf(page).getByRole("button", { name: /Leave/ }).click().catch(() => undefined);
    }
  } else console.log("\n(calls are not configured here: no call checked)");

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nthe student turns the link off");
  await owner.page.keyboard.press("Escape");
  await owner.page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  await section.getByRole("button", { name: "Turn off" }).click();
  check(
    await until(owner.page, async () => (await stored(guestPage, guest.seen, FILE)).status >= 400, 20_000),
    "the guest's next request is refused",
    String((await stored(guestPage, guest.seen, FILE)).status),
  );

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} catch (error) {
  check(false, "the run finished", error?.stack ?? String(error));
} finally {
  if (restore?.config)
    await call(restore.page, restore.seen, "POST", "/admin/workspace/config", {
      activity_id: restore.id,
      config: restore.config,
    }).catch(() => undefined);
  await browser.close();
}
process.exit(finish());
