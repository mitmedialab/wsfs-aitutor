/**
 * Moving between files, which is what people do all day -- the two things
 * agents found breaking when they did it:
 *
 *   1. a notebook keeps its kernel while another file is in front: the
 *      variable one cell made is there for the next cell, after a trip away
 *   2. keys typed into another file after drawing go into that file, not
 *      to the whiteboard's tool shortcuts (`t`, `e`, `n`, `f`, ... a stray
 *      sticky note, and letters missing from what was typed) -- and back on
 *      the board, its shortcuts work again
 *
 *   node e2e/browser/switching.mjs      # from the repo root, with the stack up
 */
import { editorText } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("switching", { tabs: 1 });
const [page] = pages;
const NB = `kernel-${stamp}.ipynb`;
const JSON_NAME = `notes-${stamp}.tree.json`;
const BOARD = `sketch-${stamp}.board`;

try {
  await create(NB);
  await create(JSON_NAME, '{\n  "note": ""\n}');
  await create(BOARD);

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\na notebook's kernel, across a trip to another file");
  await open(page, NB);
  const cell = (n) => page.locator(`[data-region="cell"][data-index="${n}"]:visible`);
  await cell(0).locator('[data-region="cell-source"]').waitFor({ timeout: 30_000 });
  await cell(0).locator('[data-region="cell-source"]').click();
  await page.keyboard.type("x = 41");
  await cell(0).locator('[data-region="cell-run"]').click();
  check(
    await until(page, async () => /\[1\]/.test(await cell(0).locator('[data-region="cell-count"]').innerText()), 240_000),
    "the first cell runs",
  );
  await open(page, JSON_NAME);
  await page.locator('[data-region="json-tree"]:visible').first().waitFor({ timeout: 30_000 });
  await open(page, NB);
  await page.locator('[data-region="cell-adder"]:visible').nth(1).locator('[data-region="add-code"]').click();
  await cell(1).locator('[data-region="cell-source"]').click();
  await page.keyboard.type("print(x + 1)");
  await cell(1).locator('[data-region="cell-run"]').click();
  const output = () => cell(1).locator('[data-region="cell-outputs"]').innerText().catch(() => "");
  check(await until(page, async () => (await output()).trim() !== "", 60_000) && (await output()).includes("42"),
    "after another file was in front, the next cell still sees x", JSON.stringify(await output()));

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\ntyping into a file just after drawing");
  await open(page, BOARD);
  const canvas = page.locator('[data-region="board"] .tl-canvas:visible').first();
  await canvas.waitFor({ timeout: 30_000 });
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height - 140 } });
  await page.keyboard.press("r");
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  for (let n = 1; n <= 8; n++) await page.mouse.move(box.x + 200 + n * 20, box.y + 200 + n * 12);
  await page.mouse.up();
  const shapes = async () => {
    try {
      return Object.values(JSON.parse(await stored(BOARD)).records).filter((one) => one.typeName === "shape").length;
    } catch {
      return -1;
    }
  };
  check(await until(page, async () => (await shapes()) === 1, 20_000), "a rectangle is drawn");

  await open(page, JSON_NAME);
  await page.locator(".document .text-editor .monaco-editor:visible").first().click({ position: { x: 300, y: 10 } });
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  // Every one of these is a tldraw shortcut.
  await page.keyboard.type("ten fast notes, drawn", { delay: 20 });
  check(
    await until(page, async () => (await editorText(page)).includes('"note": "ten fast notes, drawn"')),
    "every key went into the file",
    (await editorText(page)).match(/"note": "[^"]*"/)?.[0],
  );
  await page.waitForTimeout(2000);
  check((await shapes()) === 1, "and the board is as it was -- no sticky note, nothing else drawn", `${await shapes()} shapes`);

  // And back: the board takes the keyboard again when it is clicked.
  await open(page, BOARD);
  await canvas.waitFor({ timeout: 30_000 });
  await canvas.click({ position: { x: box.width / 2, y: box.height - 140 } });
  await page.keyboard.press("r");
  await page.mouse.move(box.x + 420, box.y + 200);
  await page.mouse.down();
  for (let n = 1; n <= 8; n++) await page.mouse.move(box.x + 420 + n * 20, box.y + 200 + n * 12);
  await page.mouse.up();
  check(await until(page, async () => (await shapes()) === 2, 20_000), "back on the board, its shortcuts work again: a second rectangle", `${await shapes()} shapes`);

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
