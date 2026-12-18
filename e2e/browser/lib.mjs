import { chromium } from "playwright-core";
import { chromePath, keepingVideos, APP } from "./agent.mjs";
/**
 * `--ignore-certificate-errors` is not laziness: every request out of this
 * container is TLS-intercepted by the devcontainer proxy, and Chromium ships
 * its own trust store that has never heard of that CA. Without this, any
 * third-party CDN the app uses -- pyodide above all -- fails with a bare
 * "Failed to fetch" that looks exactly like an application bug.
 */
export const launch = async () =>
  keepingVideos(
    await chromium.launch({
      // Found rather than named: see `chromePaths` in agent.mjs. CHROME= still wins.
      executablePath: chromePath(),
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--ignore-certificate-errors"],
      // SLOW=<ms> paces each action for a person watching (see `recording` in agent.mjs).
      slowMo: Number(process.env.SLOW ?? 0),
    }),
  );

/**
 * Sign in as `email` through the login page's development form, as a person
 * would: the form loads `/dev/session`, which sets the cookie and comes back.
 * Only a development backend shows that form.
 *
 * BACK TO THE SITE ROOT (`?route=` says so), not to the courses a sign-in
 * lands on by itself: the caller goes on to wherever it is testing, and
 * loading the whole workspace on the way there costs every script seconds.
 */
export const signIn = async (context, email, app = APP) => {
  const page = await context.newPage();
  await page.goto(`${app}/login?route=${Buffer.from("/").toString("base64url")}`, { waitUntil: "networkidle", timeout: 90_000 });
  await page.getByLabel("Any other email").fill(email);
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 90_000 }),
    page.getByRole("button", { name: "Sign in", exact: true }).click(),
  ]);
  return page;
};

/**
 * Open the workspace at `route` -- `/app/?activity=<slug>` for your own, or a
 * share link for somebody else's -- and wait for its file tree.
 *
 * BY LINK, because that is the only way anybody reaches one: the app has no
 * list of workspaces to pick from. A course page links to an activity by its
 * slug, and a classmate's workspace is reached by the link they share.
 */
export const openWorkspace = async (page, route, app = APP) => {
  await page.goto(new URL(route, app).href, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await treeShown(page);
};

/**
 * Wait for the workspace's file tree, the first thing that proves it opened.
 *
 * NOT `networkidle`: a workspace holds a stream open for as long as it is
 * open, so its network is never idle and that wait only ever times out.
 */
export const treeShown = (page) =>
  page.waitForFunction(
    () => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    // The options are the THIRD argument; the second is what the function is given.
    undefined,
    { timeout: 120_000 },
  );
