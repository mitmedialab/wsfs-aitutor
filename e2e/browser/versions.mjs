/**
 * Looking at a file's old versions, in each kind of editor.
 *
 *   1. code: a version is colored as code and cannot be typed in; compared
 *      with the file now, and with the version before it, the older is on
 *      the left and only the lines that differ are marked; the comparison
 *      follows what is typed meanwhile in another tab
 *   2. a deck, a board and a notebook are drawn as themselves, read-only,
 *      and compared side by side, or as text when asked
 *   3. the tutor goes on finding the file itself, not the version looked at,
 *      while the dialog is open and after
 *   4. looking changes nothing: the server holds what it held
 *
 *   node e2e/browser/versions.mjs      # from the repo root, with the stack up
 *   ONLY=code,deck runs those kinds alone (code, deck, board, notebook)
 *   SHOTS=<folder> keeps a picture of each step
 */
import { check, COLORS, finish, openHistory, session, until } from "./collab.mjs";

const { browser, pages, create, open, stored, errors, stamp } = await session("versions");
const [a, b] = pages;
const names = { code: `mean-${stamp}.py`, deck: `cells-${stamp}.cards`, board: `plan-${stamp}.board`, notebook: `lab-${stamp}.ipynb` };

const dialog = a.locator('[role="dialog"]');
const region = (name) => dialog.locator(`[data-region="${name}"]`);
const versions = region("version");
const shot = async (name) => process.env.SHOTS && (await a.screenshot({ path: `${process.env.SHOTS}/${name}.png` }));
const history = async (count) => {
  await openHistory(a);
  return until(a, async () => (await versions.count()) >= count, 20_000);
};
const close = async () => {
  await a.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 10_000 });
};
const isStored = (name, has) => until(a, async () => has((await stored(name)) ?? ""), 30_000);
/** What the tutor would read for a file: the open document it finds by its path. */
const tutorReads = (name) => a.evaluate((name) => window.__documents.find(name)?.text(), name);
const lines = async (locator) => (await locator.locator(".view-lines").first().innerText()).replace(/\u00a0/g, " ");
const sides = region("comparison").locator(".monaco-diff-editor");
/** Pick versions, newest first, until one satisfies `is`. */
const find = async (is) => {
  for (let n = 0; n < (await versions.count()); n++) {
    await versions.nth(n).click();
    if (await until(a, is, 4_000)) return true;
  }
  return false;
};

const wanted = process.env.ONLY?.split(",") ?? Object.keys(names);

let code = 1;
try {
  if (wanted.includes("code")) {
    console.log("\na Python file");
    await create(names.code, "def mean(numbers):\n    return sum(numbers)\n");
    await open(a, names.code);
    await until(a, async () => (await a.locator(".monaco-editor .view-lines").count()) > 0, 60_000);
    await a.locator(".monaco-editor .view-lines").first().click();
    await a.keyboard.press("Control+End");
    await a.keyboard.type("\nprint(mean([1, 2]))", { delay: 15 });
    await isStored(names.code, (text) => text.includes("print(mean"));
    check(await history(2), "its history lists its versions", `${await versions.count()}`);
    await versions.last().click();
    const preview = region("preview").locator(".monaco-editor");
    check(await until(a, async () => (await preview.count()) === 1 && (await lines(preview)).startsWith("def mean"), 30_000), "one is shown in an editor");
    check(
      await until(a, async () => (await preview.locator(".view-line span[class*=mtk]").evaluateAll((all) => new Set(all.map((one) => getComputedStyle(one).color)).size)) > 1, 15_000),
      "colored as Python",
    );
    await preview.locator(".view-lines").click();
    await a.keyboard.type("zzz");
    check(!(await lines(preview)).includes("zzz"), "and cannot be typed in");
    check((await preview.locator(".squiggly-error, .squiggly-warning").count()) === 0, "nor is it analyzed");
    await shot("code-view");

    await region("mode-compare").click();
    check(await until(a, async () => (await sides.count()) === 1 && (await sides.locator(".line-insert, .char-insert").count()) > 0, 30_000), "compared with the file now, its new lines are marked");
    const labels = async () => [await region("older").innerText(), await region("newer").innerText()];
    check((await labels())[1] === "The file now", "the file now is on the right", JSON.stringify(await labels()));
    await shot("code-compare");
    await open(b, names.code);
    await until(b, async () => (await b.locator(".monaco-editor .view-lines").count()) > 0, 60_000);
    await b.locator(".monaco-editor .view-lines").first().click();
    await b.keyboard.press("Control+Home");
    await b.keyboard.type("# from b\n");
    check(await until(a, async () => (await sides.locator(".modified .view-lines").innerText()).replace(/\u00a0/g, " ").includes("# from b"), 20_000), "and what somebody else types now appears there");
    await versions.first().click();
    await region("compare-with").selectOption("before");
    check(await until(a, async () => (await labels())[0] !== "" && (await labels())[1] !== "The file now", 10_000), "compared with the one before it instead", JSON.stringify(await labels()));
    await close();
  }

  if (wanted.includes("deck")) {
    console.log("\na deck");
    await create(names.deck);
    await open(a, names.deck);
    const title = a.locator('[data-region="deck-title"]:visible');
    await title.waitFor({ timeout: 30_000 });
    await title.click();
    await a.keyboard.type("Cells", { delay: 20 });
    await isStored(names.deck, (text) => text.includes('"Cells"'));
    await a.waitForTimeout(1500);
    await title.click();
    await a.keyboard.press("Control+a");
    await a.keyboard.type("Energy", { delay: 20 });
    await isStored(names.deck, (text) => text.includes('"Energy"'));
    await history(2);
    const oldTitle = region("preview").locator('[data-region="deck-title"]');
    check(await find(async () => (await oldTitle.inputValue().catch(() => "")) === "Cells"), "an old one is drawn as a deck");
    check(await oldTitle.evaluate((input) => input.readOnly || input.disabled), "read-only");
    check((await tutorReads(names.deck))?.includes('"Energy"'), "the tutor still finds the deck as it is now");
    await shot("deck-view");
    await region("mode-compare").click();
    await region("compare-with").selectOption("now");
    const drawn = region("comparison").locator('[data-region="deck-title"]');
    check(
      await until(a, async () => (await drawn.count()) === 2 && (await drawn.nth(0).inputValue()) === "Cells" && (await drawn.nth(1).inputValue()) === "Energy", 10_000),
      "compared, both decks are drawn, the older on the left",
    );
    await shot("deck-compare");
    await region("as-text").check();
    check(await until(a, async () => (await sides.count()) === 1, 15_000), "or their text, line by line");
    await shot("deck-text");
    await region("as-text").uncheck();
    await region("mode-view").click();
    await close();
    check((await tutorReads(names.deck))?.includes('"Energy"'), "and after closing");
    check((await stored(names.deck)).includes('"Energy"'), "looking changed nothing");
  }

  if (wanted.includes("board")) {
    console.log("\na whiteboard");
    await create(names.board);
    await open(a, names.board);
    const board = a.locator('[data-region="board"]:visible').first();
    await board.locator(".tl-canvas").waitFor({ timeout: 60_000 });
    await a.waitForTimeout(1000);
    const draw = async (x) => {
      const box = await board.boundingBox();
      await a.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await a.keyboard.press("r");
      await a.mouse.move(box.x + x, box.y + 120);
      await a.mouse.down();
      await a.mouse.move(box.x + x + 90, box.y + 200, { steps: 6 });
      await a.mouse.up();
    };
    const shapes = (text) => (text.match(/"typeName": ?"shape"/g) ?? []).length;
    await draw(120);
    await isStored(names.board, (text) => shapes(text) === 1);
    await a.waitForTimeout(1500);
    await draw(300);
    check(await isStored(names.board, (text) => shapes(text) === 2), "two shapes are drawn, one after the other");
    await history(2);
    const old = region("preview").locator(".tl-shape");
    check(await find(async () => (await region("preview").locator(".tl-canvas").count()) === 1 && (await old.count()) === 1), "the version with one shape is drawn as a board");
    const camera = () => region("preview").locator(".tl-html-layer.tl-shapes, .tl-shapes").first().getAttribute("style");
    const before = await camera();
    const canvas = await region("preview").locator(".tl-canvas").boundingBox();
    await a.mouse.move(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await a.mouse.wheel(0, 150);
    check(await until(a, async () => (await camera()) !== before, 5_000), "which can be moved about", `${before} then ${await camera()}`);
    check(shapes((await tutorReads(names.board)) ?? "") === 2 || (await a.evaluate((name) => window.__documents.find(name) !== undefined, names.board)), "the tutor still finds the board");
    await shot("board-view");
    await region("mode-compare").click();
    const canvases = region("comparison").locator(".tl-canvas");
    check(
      await until(a, async () => (await canvases.count()) === 2 && (await canvases.nth(0).locator(".tl-shape").count()) === 1 && (await canvases.nth(1).locator(".tl-shape").count()) === 2, 20_000),
      "compared, one shape on the left and two on the right",
    );
    await shot("board-compare");
    await region("mode-view").click();
    await close();
    check(await a.evaluate((name) => window.__documents.find(name) !== undefined, names.board), "the tutor finds the board after closing");
    check(shapes(await stored(names.board)) === 2, "looking changed nothing");
  }

  if (wanted.includes("notebook")) {
    console.log("\na notebook");
    await create(names.notebook);
    await open(a, names.notebook);
    const cell = a.locator('[data-region="notebook"] textarea:visible, textarea[data-focus-key^="source:"]:visible').first();
    await cell.waitFor({ timeout: 30_000 });
    await cell.click();
    await a.keyboard.type("x = 1", { delay: 20 });
    await isStored(names.notebook, (text) => text.includes("x = 1"));
    await a.waitForTimeout(1500);
    await a.keyboard.type("23", { delay: 20 });
    await isStored(names.notebook, (text) => text.includes("x = 123"));
    await history(2);
    const source = region("preview").locator("textarea").first();
    check(await find(async () => (await source.inputValue().catch(() => "")) === "x = 1"), "an old one is drawn as a notebook");
    await shot("notebook-view");
    await region("restore").click();
    await dialog.waitFor({ state: "detached", timeout: 30_000 });
    check(await until(a, async () => (await cell.inputValue()) === "x = 1", 20_000), "and restored, the notebook says it again");
  }

  const ours = errors.filter((error) => !error.endsWith(COLORS));
  if (ours.length < errors.length) console.log(`  (Monaco lost count of its colors: ${errors.length - ours.length} errors)`);
  check(ours.length === 0, "no errors in the pages", ours.slice(0, 3).join(" | "));
  code = finish();
} catch (error) {
  console.error(error);
  await shot("failed");
} finally {
  await browser.close();
}
process.exit(code);
