/**
 * A Rustlings-shaped `.rs` file in a student's workspace: a `main`, and tests
 * beside it, one passing and one failing. Run runs `main`; Test, beside Run
 * in the terminal, runs the tests instead and shows cargo test's report.
 * `run-rust.mjs` checks the kernel itself, case by case.
 *
 *   DEV_ID=<id> node e2e/browser/run-rust-tests-in-workspace.mjs
 *
 * `SHOTS=<dir>` keeps a screenshot after each run; `VIDEO=<dir> SLOW=150`
 * records it (see `agent.mjs`).
 */
import { check, finish, session, until } from "./collab.mjs";

const EXERCISE = `// double should double any number; the tests say whether it does.
fn main() {
    println!("4 doubled is {}", double(4));
}

fn double(n: i32) -> i32 {
    n * 2
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubles_two() {
        assert_eq!(double(2), 4);
    }

    #[test]
    fn doubles_a_negative() {
        assert_eq!(double(-3), 6);
    }
}
`;

const { browser, pages, create, open, errors } = await session("rust-tests", { tabs: 1 });
const page = pages[0];
const outputs = () => page.locator('[data-region="outputs"]').first().innerText();
const shot = (name) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : undefined);
let code = 1;
try {
  const made = await create("exercise.rs", EXERCISE);
  check(made === 200, "a Rustlings-shaped exercise.rs is made", String(made));
  await open(page, "exercise.rs");
  await page.locator(".monaco-editor .view-line").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);

  await page.getByRole("button", { name: "Run", exact: true }).first().click();
  await until(page, async () => (await outputs()).includes("4 doubled is 8"), 180_000);
  await page.waitForTimeout(1500);
  const ran = await outputs();
  check(
    ran.includes("4 doubled is 8") && !ran.includes("running 2 tests"),
    "Run runs main, and not the tests",
    JSON.stringify(ran),
  );
  await shot("run");

  const test = page.locator('[data-region="run-tests"]').first();
  const offered = await test.isVisible().catch(() => false);
  check(offered, "Test is offered beside Run, since the file has tests main does not run");
  if (offered) {
    await test.hover();
    await page.waitForTimeout(800);
    await test.click();
    await until(page, async () => (await outputs()).includes("test result:"), 120_000);
    await page.waitForTimeout(2500);
    const tested = await outputs();
    check(
      /running 2 tests\s+test tests::doubles_a_negative \.\.\. FAILED\s+test tests::doubles_two \.\.\. ok/.test(tested) &&
        tested.includes("---- tests::doubles_a_negative ----") &&
        /left: -6\s+right: 6/.test(tested) &&
        tested.includes("test result: FAILED. 1 passed; 1 failed; 0 ignored") &&
        tested.includes("TestsFailed"),
      "Test runs both tests and reports them as cargo test does, the failure with its assertion",
      JSON.stringify(tested.slice(-600)),
    );
    check(
      tested.split("Run 2")[1] !== undefined && !tested.split("Run 2")[1].includes("4 doubled is 8"),
      "main does not run when the tests do",
    );
    // Scrolled to the report's end, which is what a student reads first.
    await page.locator('[data-region="outputs"]').first().evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.waitForTimeout(1500);
    await shot("test");
  }
  check(errors.length === 0, "no errors in the page", errors.join("; "));
  code = finish();
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
}
process.exit(code);
