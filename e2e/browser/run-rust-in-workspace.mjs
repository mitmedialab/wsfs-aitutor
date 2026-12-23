/**
 * A `.rs` file in a student's workspace, as they would use it: it is
 * highlighted as Rust, Run compiles and runs it, the question it asks with
 * `read_line` is answered in the terminal under it, a second file beside it
 * is part of the crate (`mod shapes;`), and `rand` is there to use.
 * `run-rust.mjs` checks the kernel itself, case by case.
 *
 *   node e2e/browser/run-rust-in-workspace.mjs
 */
import { check, finish, session } from "./collab.mjs";

const { browser, pages, create, open, errors } = await session("rust-workspace", { tabs: 1 });
const page = pages[0];
let code = 1;
try {
  const shapes = await create(
    "shapes.rs",
    `pub struct Point {
    pub x: i32,
    pub y: i32,
}

impl Point {
    pub fn scale(&self, k: i32) -> Point {
        Point { x: self.x * k, y: self.y * k }
    }
}
`,
  );
  const made = await create(
    "main.rs",
    `mod shapes;

use std::io;

fn main() {
    let mut name = String::new();
    print!("Who is learning Rust? ");
    io::Write::flush(&mut io::stdout()).unwrap();
    io::stdin().read_line(&mut name).unwrap();
    println!("Hello, {}", name.trim().to_uppercase());
    for k in [1, 2, 3] {
        let p = shapes::Point { x: 1, y: 2 }.scale(k);
        println!("({}, {})", p.x, p.y);
    }
    let die: u32 = rand::random_range(1..=6);
    println!("a die: {}", (1..=6).contains(&die));
}
`,
  );
  check(made === 200 && shapes === 200, "two .rs files are made", `${made} ${shapes}`);
  await open(page, "main.rs");
  await page.locator(".monaco-editor .view-line").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  const kinds = await page
    .locator(".monaco-editor .view-line span[class*=mtk]")
    .evaluateAll((spans) => new Set(spans.map((span) => span.className)).size);
  check(kinds >= 4, "it is highlighted as Rust", `${kinds} kinds of token`);

  await page.getByRole("button", { name: "Run", exact: true }).first().click();
  const field = page.locator("[data-region=stdin-field]").first();
  await field.waitFor({ timeout: 180_000 });
  await field.fill("ferris");
  await field.press("Enter");
  await page
    .waitForFunction(() => document.querySelector('[data-region="outputs"]')?.textContent?.includes("a die:"), null, {
      timeout: 60_000,
    })
    .catch(() => {});
  const output = await page.locator('[data-region="outputs"]').innerText();
  check(
    /Who is learning Rust\? ferris\s+Hello, FERRIS\s+\(1, 2\)\s+\(2, 4\)\s+\(3, 6\)\s+a die: true/.test(output),
    "Run compiles both files and runs them, with rand, and its question is answered in the terminal",
    JSON.stringify(output),
  );
  check(errors.length === 0, "no errors in the page", errors.join("; "));
  code = finish();
} catch (error) {
  console.error(error);
} finally {
  await browser.close();
}
process.exit(code);
