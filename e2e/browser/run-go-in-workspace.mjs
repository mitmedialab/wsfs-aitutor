/**
 * A `.go` file in a student's workspace, as they would use it: it is
 * highlighted as Go, Run runs it, and the question it asks with `fmt.Scanln`
 * is answered in the terminal under it. `run-go.mjs` checks the kernel
 * itself, case by case.
 *
 *   node e2e/browser/run-go-in-workspace.mjs
 */
import { check, finish, session } from "./collab.mjs";

const { browser, pages, create, open, errors } = await session("go-workspace", { tabs: 1 });
const page = pages[0];
let code = 1;
try {
  const made = await create(
    "hello.go",
    `package main

import (
\t"fmt"
\t"strings"
)

type Point struct{ X, Y float64 }

func (p Point) Scale(k float64) Point { return Point{p.X * k, p.Y * k} }

func main() {
\tvar name string
\tfmt.Print("Who is learning Go? ")
\tfmt.Scanln(&name)
\tfmt.Println("Hello,", strings.ToUpper(name))
\tfor _, k := range []float64{1, 2, 3} {
\t\tfmt.Println(Point{1, 2}.Scale(k))
\t}
}
`,
  );
  check(made === 200, "a .go file is made", String(made));
  await open(page, "hello.go");
  await page.locator(".monaco-editor .view-line").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(2000);
  const kinds = await page
    .locator(".monaco-editor .view-line span[class*=mtk]")
    .evaluateAll((spans) => new Set(spans.map((span) => span.className)).size);
  check(kinds >= 4, "it is highlighted as Go", `${kinds} kinds of token`);

  await page.getByRole("button", { name: "Run", exact: true }).first().click();
  const field = page.locator("[data-region=stdin-field]").first();
  await field.waitFor({ timeout: 90_000 });
  await field.fill("gopher");
  await field.press("Enter");
  await page
    .waitForFunction(() => document.querySelector('[data-region="outputs"]')?.textContent?.includes("{3 6}"), null, {
      timeout: 60_000,
    })
    .catch(() => {});
  const output = await page.locator('[data-region="outputs"]').innerText();
  check(
    /Who is learning Go\? gopher\s+Hello, GOPHER\s+\{1 2\}\s+\{2 4\}\s+\{3 6\}/.test(output),
    "Run runs it, and its question is answered in the terminal",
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
