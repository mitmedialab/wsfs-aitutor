/**
 * Whether a workspace opens at all, and what is typed in it is saved. `served.mjs`
 * can only say that the right files are served. Run it before a set of checks: with
 * a page that stops at an error each of them waits for two minutes and says so badly.
 *
 *   node e2e/browser/opens.mjs
 */
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { classmates } from "./people.mjs";

const browser = await launch();
try {
  const { people: [ada], stored } = await classmates(browser, "opens", ["ada"], { isCuttable: false, height: 1000 });
  await ada.page.locator('[data-region="file"] .monaco-editor').first().click();
  await ada.page.keyboard.press("Control+Home");
  await ada.page.keyboard.type("# it opens\n", { delay: 30 });
  check(await until(ada.page, async () => (await stored()).startsWith("# it opens\n"), 20_000), "a workspace opens, and what is typed is saved");
  check(ada.errors.length === 0, "no errors in the page", ada.errors.slice(0, 3).join(" | "));
} catch (reason) {
  check(false, "a workspace opens", String(reason).split("\n")[0]);
} finally {
  await browser.close();
}
process.exit(finish());
