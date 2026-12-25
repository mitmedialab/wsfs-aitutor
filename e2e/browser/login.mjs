/**
 * The sign-in page of a development backend, as a person meets it.
 *
 *   node browser/login.mjs
 *
 *   1. it shows the development sign-in, listing the seeded people, and has
 *      no password field anywhere
 *   2. clicking the seeded admin signs in as them (the admin page answers)
 *   3. any other email signs in too, and lands where `?route=` said, with
 *      its query intact; the workspace's account menu names them, and offers
 *      no admin page to somebody who administers nothing
 *   4. a sign-in that names nowhere to go lands on the courses; the site root
 *      then says who is signed in, offers the admin page to an admin, and
 *      signs out (after which the session is gone)
 *
 * Needs `./dev.sh` (or any backend with `ENVIRONMENT=development` and the
 * seed). A deployment shows none of this: see
 * `test_development_sign_in_is_offered_only_in_development`.
 */
import { launch } from "./lib.mjs";
import { APP, recording } from "./agent.mjs";

const RUN = process.env.RUN ?? Date.now().toString(36);
const failures = [];
const check = (ok, what, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}${ok || detail === undefined ? "" : ` -- ${JSON.stringify(detail)}`}`);
  if (!ok) failures.push(what);
};

/** `route` as the app writes it into `/login?route=`: base64url of a path and query. */
const encoded = (route) => Buffer.from(route).toString("base64url");

const browser = await launch();
try {
  // ---- 1 ----
  const first = await browser.newContext({ viewport: { width: 1000, height: 800 }, ignoreHTTPSErrors: true, ...recording({ width: 1000, height: 800 }) });
  const page = await first.newPage();
  await page.goto(`${APP}/login`, { waitUntil: "networkidle", timeout: 90_000 });
  const section = page.getByRole("region", { name: "Development sign-in" });
  await section.waitFor({ timeout: 30_000 });
  const people = (await section.locator("li a").allTextContents()).map((text) => text.replace(/\s+/g, " ").trim());
  check(
    people.some((one) => one.startsWith("admin@example.edu") && one.includes("Platform admin")) &&
      people.some((one) => one.startsWith("student1@example.edu")),
    "the development sign-in lists the seeded people, with who each is",
    people,
  );
  check((await page.locator('input[type="password"]').count()) === 0, "and there is no password field");

  // ---- 2 ----
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60_000 }),
    section.getByRole("link", { name: /admin@example\.edu/ }).click(),
  ]);
  const admin = await page.evaluate(async () => {
    const token = await fetch("/backend/login/access_token", { credentials: "include" });
    const { access_token } = await token.json();
    const check = await fetch("/backend/admin/check", { headers: { Authorization: `Bearer ${access_token}` } });
    return { status: check.status, body: await check.json().catch(() => null) };
  });
  check(admin.status === 200 && admin.body?.platform_admin === true, "one click signs in as the seeded admin", admin);
  await first.close();

  // ---- 3 ----
  const second = await browser.newContext({ viewport: { width: 1000, height: 800 }, ignoreHTTPSErrors: true, ...recording({ width: 1000, height: 800 }) });
  const other = await second.newPage();
  const route = "/app/?activity=week-1-python";
  await other.goto(`${APP}/login?route=${encoded(route)}`, { waitUntil: "networkidle", timeout: 90_000 });
  await other.getByLabel("Any other email").fill(`Login-${RUN}@Example.edu`);
  await Promise.all([
    other.waitForURL((url) => url.pathname.startsWith("/app"), { timeout: 60_000 }),
    other.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  const landed = new URL(other.url());
  check(landed.pathname + landed.search === route, "any other email signs in and lands where ?route= said", landed.href);
  const who = await other.evaluate(async () => {
    const token = await fetch("/backend/login/access_token", { credentials: "include" });
    const { access_token } = await token.json();
    const info = await fetch("/backend/user/info", { headers: { Authorization: `Bearer ${access_token}` } });
    return info.json();
  });
  check(who.email === `login-${RUN}@example.edu`.toLowerCase(), "as that email, lowercased like every sign-in", who);
  await other.getByRole("button", { name: "Account" }).click({ timeout: 60_000 });
  const menu = other.locator('[data-region="account-menu"]');
  await menu.waitFor({ timeout: 30_000 });
  const offered = (await menu.locator("a").allTextContents()).map((text) => text.trim());
  check(
    (await menu.locator('[data-region="account-email"]').textContent())?.trim() === who.email &&
      offered.join() === "Your courses",
    "the workspace's account menu names them, and offers no admin page",
    offered,
  );
  await second.close();

  // ---- 4 ----
  const third = await browser.newContext({ viewport: { width: 1000, height: 800 }, ignoreHTTPSErrors: true, ...recording({ width: 1000, height: 800 }) });
  const home = await third.newPage();
  await home.goto(`${APP}/login`, { waitUntil: "networkidle", timeout: 90_000 });
  await Promise.all([
    home.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 60_000 }),
    home.getByRole("region", { name: "Development sign-in" }).getByRole("link", { name: /admin@example\.edu/ }).click(),
  ]);
  check(new URL(home.url()).pathname === "/app/", "a sign-in that names nowhere lands on the courses", home.url());
  await home.locator('[data-region="picker-account"]').waitFor({ timeout: 60_000 });
  await home.goto(`${APP}/`, { waitUntil: "networkidle", timeout: 90_000 });
  const signedInAs = home.locator('[data-region="signed-in-as"]');
  await signedInAs.waitFor({ timeout: 30_000 });
  const places = (await home.getByRole("navigation", { name: "Where to go" }).locator("a, button").allTextContents()).map((text) => text.trim());
  check(
    (await signedInAs.textContent())?.replace(/\s+/g, " ").trim() === "Signed in as admin@example.edu" &&
      places.join() === "Your courses,Course admin,Sign out",
    "the site root says who is signed in, and offers an admin the admin page",
    places,
  );
  await home.getByRole("button", { name: "Sign out" }).click();
  await home.getByRole("link", { name: "Sign in" }).waitFor({ timeout: 60_000 });
  const after = await home.evaluate(async () => (await fetch("/backend/login/access_token", { credentials: "include" })).status);
  check(after === 401, "signing out ends the session, and the root offers Sign in", after);
  await third.close();
} finally {
  await browser.close();
}

console.log(failures.length ? `\n${failures.length} failed` : "\nall passed");
process.exit(failures.length ? 1 : 0);
