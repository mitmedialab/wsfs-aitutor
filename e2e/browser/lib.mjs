import { chromium } from "playwright-core";
import { chromePath } from "./agent.mjs";
/**
 * `--ignore-certificate-errors` is not laziness: every request out of this
 * container is TLS-intercepted by the devcontainer proxy, and Chromium ships
 * its own trust store that has never heard of that CA. Without this, any
 * third-party CDN the app uses -- pyodide above all -- fails with a bare
 * "Failed to fetch" that looks exactly like an application bug.
 */
export const launch = () =>
  chromium.launch({
    // Found rather than named: see `chromePaths` in agent.mjs. CHROME= still wins.
    executablePath: chromePath(),
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--ignore-certificate-errors"],
  });

export const signIn = async (context, email, app = "http://localhost:5173") => {
  const page = await context.newPage();
  await page.goto(`${app}/login`, { waitUntil: "networkidle", timeout: 90_000 });
  await page.getByPlaceholder("Enter username").fill(email);
  await page.locator('input[type="checkbox"]').check();
  await Promise.all([
    page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 90_000 }),
    page.getByRole("button", { name: "Sign in as Admin" }).click(),
  ]);
  return page;
};

export const openWorkspace = async (page, event, workspace) => {
  await page.waitForTimeout(5_000);
  await page.getByRole("button", { name: "Close" }).click().catch(() => {});
  await page.waitForTimeout(1_200);
  await page.getByText("Workspaces", { exact: true }).first().click();
  await page.waitForTimeout(1_800);
  await page.getByText(event, { exact: true }).first().click();
  await page.waitForTimeout(2_500);
  await page.getByText(workspace, { exact: true }).first().click();
  await page.waitForTimeout(12_000);
};
