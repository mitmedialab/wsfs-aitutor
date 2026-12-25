/**
 * A notebook is its file's JSON text, in two tabs.
 *
 * A `.ipynb` file opens as cells, and the cells are the file's shared text
 * -- Jupyter's own format -- in its ordinary room. End to end, in the app:
 *
 *   1. a new, empty notebook is written as one, and stored
 *   2. typing in a cell reaches the other tab
 *   3. both tabs typing into ONE cell at once keep both their typing
 *   4. both tabs adding a cell at once keep both cells
 *   5. cells run in one kernel the notebook holds: one cell's variable is
 *      the next one's, and the output reaches the other tab and the file
 *   6. the notebook's text, in Monaco, edits the cells
 *   7. deleting a cell while somebody types in it: the cell goes
 *   8. both tabs moving one cell at once: it moves once
 *   9. the file on the server is one notebook Jupyter would open
 *
 *   node e2e/browser/notebook.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("notebook");
const [a, b] = pages;
const NAME = `analysis-${stamp}.ipynb`;

const cell = (page, n) => page.locator(`[data-region="cell"][data-index="${n}"]`);
const source = (page, n) => cell(page, n).locator('[data-region="cell-source"]');
const sourceOf = (page, n) => source(page, n).inputValue().catch(() => undefined);
const cellsIn = (page) => page.locator('[data-region="cell"]').count();
const allSources = (page) =>
  page.locator('[data-region="cell-source"]').evaluateAll((areas) => areas.map((area) => area.value));
const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
/** Type into a cell at its end, a key at a time, the way a person does. */
const typeAtEnd = async (page, n, typed, delay = 25) => {
  await source(page, n).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(typed, { delay });
};
const typeAtStart = async (page, n, typed, delay = 25) => {
  await source(page, n).click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type(typed, { delay });
};

try {
  check((await create(NAME)) === 200, "an empty .ipynb file was created");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nopening a new, empty notebook");
  await open(a, NAME);
  check(await until(a, async () => (await cellsIn(a)) === 1, 30_000), "it opens as a notebook with one cell");
  check(
    await until(a, async () => (await parsed())?.cells?.length === 1, 20_000),
    "and the empty file is now a notebook on the server",
    `nbformat ${(await parsed())?.nbformat}.${(await parsed())?.nbformat_minor}`,
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\na second tab, and typing");
  await open(b, NAME);
  check(await until(b, async () => (await cellsIn(b)) === 1, 30_000), "the second tab shows it");
  await typeAtEnd(a, 0, "x = 41");
  check(await until(b, async () => (await sourceOf(b, 0)) === "x = 41"), "what one tab types, the other shows");

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs typing into one cell at once");
  await Promise.all([typeAtStart(a, 0, "# from A\n", 40), typeAtEnd(b, 0, "\ny = x  # from B", 40)]);
  const want = "# from A\nx = 41\ny = x  # from B";
  check(
    await until(a, async () => (await sourceOf(a, 0)) === want && (await sourceOf(b, 0)) === want),
    "both tabs end with both people's typing, whole",
    JSON.stringify(await sourceOf(a, 0)),
  );
  check(
    await until(a, async () => (await parsed())?.cells?.[0]?.source?.join("") === want, 15_000),
    "and so does the file, as Jupyter's lines",
    JSON.stringify((await parsed())?.cells?.[0]?.source),
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs adding a cell at once");
  const adder = (page) => page.locator('[data-region="cell-adder"]').nth(1);
  await Promise.all([
    adder(a).locator('[data-region="add-code"]').click(),
    adder(b).locator('[data-region="add-markdown"]').click(),
  ]);
  check(
    await until(a, async () => (await cellsIn(a)) === 3 && (await cellsIn(b)) === 3),
    "both cells are there, in both tabs",
    `${await cellsIn(a)} and ${await cellsIn(b)}`,
  );
  const kinds = async (page) =>
    page.locator('[data-region="cell"]').evaluateAll((cells) => cells.map((one) => one.dataset.kind));
  check(
    JSON.stringify(await kinds(a)) === JSON.stringify(await kinds(b)),
    "in the same order",
    (await kinds(a)).join(", "),
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nrunning cells (the first run starts Python -- it can take a while)");
  const code = (await kinds(a)).indexOf("code", 1);
  await typeAtEnd(a, code, "print(x + y + 1)");
  await cell(a, 0).locator('[data-region="cell-run"]').click();
  check(
    await until(a, async () => /\[1\]/.test(await cell(a, 0).locator('[data-region="cell-count"]').innerText()), 240_000),
    "the first cell runs",
  );
  await cell(a, code).locator('[data-region="cell-run"]').click();
  const outputOf = (page, n) => cell(page, n).locator('[data-region="cell-outputs"]').innerText().catch(() => "");
  check(
    await until(a, async () => (await outputOf(a, code)).includes("83"), 60_000),
    "the next cell sees its variables: 41 + 41 + 1",
    JSON.stringify(await outputOf(a, code)),
  );
  check(await until(b, async () => (await outputOf(b, code)).includes("83")), "the other tab shows the output");
  check(
    await until(a, async () => {
      const outputs = (await parsed())?.cells?.[code]?.outputs ?? [];
      const text = (one) => (Array.isArray(one.text) ? one.text.join("") : String(one.text));
      return outputs.some((one) => one.output_type === "stream" && text(one).includes("83"));
    }),
    "and the file holds it, as a Jupyter stream output",
  );

  // ── 5½ ──────────────────────────────────────────────────────────────────
  console.log("\na figure and a lot of printing: the bytes go to the workspace, the file keeps references");
  const ends = await cellsIn(a);
  await a.locator('[data-region="cell-adder"]:visible').nth(ends).locator('[data-region="add-code"]').click();
  check(await until(a, async () => (await cellsIn(a)) === ends + 1), "a cell is added at the end");
  await typeAtEnd(
    a,
    ends,
    'import matplotlib.pyplot as plt\nplt.plot([1, 3, 2])\nplt.show()\nfor i in range(3000): print("line", i)',
    5,
  );
  await cell(a, ends).locator('[data-region="cell-run"]').click();
  const ASSET = "application/vnd.wsfs.asset+json";
  const figureCell = async () => (await parsed())?.cells?.[ends];
  check(
    await until(a, async () => ((await figureCell())?.outputs ?? []).some((one) => one.data?.[ASSET]?.held?.["image/png"]), 240_000),
    "the stored cell names its figure by digest",
  );
  const kept = await figureCell();
  const raw = JSON.stringify(kept);
  check(!raw.includes('"image/png":"iVBOR') && !/"image\/png":\s*"[A-Za-z0-9+/]{100}/.test(raw), "and holds no base64 of it");
  check(
    kept.outputs.some((one) => one.output_type === "stream" && [one.text].flat().join("").startsWith("line 0\n")) &&
      kept.outputs.some((one) => one.data?.[ASSET]?.stream === "stdout") &&
      !raw.includes("line 2999"),
    "the printing keeps its first lines in place, and the rest is held",
    JSON.stringify(kept.outputs.map((one) => [one.output_type, one.name ?? Object.keys(one.data ?? {}).join("+"), JSON.stringify(one.text ?? one.data?.["text/plain"] ?? "").slice(0, 60)])),
  );
  check(raw.length < 8_000, "the cell is a few KB, not hundreds", `${raw.length} characters`);
  check(kept.metadata?.wsfs?.ran?.kernel?.length > 0, "and is marked with the kernel that ran it", JSON.stringify(kept.metadata));
  const figure = (page) => cell(page, ends).locator('img[data-region="cell-output"]');
  check(
    await until(b, async () => (await figure(b).count()) === 1 && (await figure(b).getAttribute("src")).startsWith("blob:"), 30_000) &&
      (await figure(b).evaluate((img) => img.complete && img.naturalWidth > 100)),
    "the other tab fetches the figure from the workspace and shows it",
  );
  check(
    await until(b, async () => (await cell(b, ends).locator('[data-region="cell-ran-elsewhere"]').count()) === 1),
    "and says these outputs came from another session's kernel",
  );
  check((await cell(a, ends).locator('[data-region="cell-ran-elsewhere"]').count()) === 0, "which the tab that ran it does not");
  await cell(b, ends).locator('[data-region="cell-output-more"]').click();
  check(
    await until(b, async () => (await outputOf(b, ends)).includes("line 2999")),
    "asked, the other tab shows the whole of the printing",
  );
  // Put the notebook back as it was, for what follows.
  await cell(a, ends).locator('[data-region="cell-delete"]').click();
  check(await until(a, async () => (await cellsIn(a)) === ends && (await cellsIn(b)) === ends), "and the cell is deleted again");

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nthe notebook's text, in Monaco");
  await b.locator('[data-region="board-text-toggle"]').click();
  const monaco = b.locator('[data-region="notebook-text"] .monaco-editor').first();
  const lines = b.locator('[data-region="notebook-text"] .view-lines').first();
  check(
    await until(b, async () => (await lines.innerText()).replace(/\u00a0/g, " ").includes('"cells": ['), 30_000),
    "the text is shown beside the cells",
  );
  // Into Monaco, and nowhere else: a cell's text area keeps the keyboard otherwise.
  const inMonaco = () => b.evaluate(() => document.activeElement?.closest("[data-region=notebook-text]") !== null);
  for (let tries = 0; tries < 5 && !(await inMonaco()); tries++) {
    // The editor's own box, not `.view-lines`: that is taller than its pane, and scrolling it "into view" takes this point off the screen.
    await b.locator('[data-region="notebook-text"] .monaco-editor').first().click({ position: { x: 140, y: 30 } });
    await b.waitForTimeout(300);
  }
  check(await inMonaco(), "and takes the keyboard");
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("Control+f");
  await b.keyboard.insertText("print(x + y + 1)");
  await b.keyboard.press("Enter");
  await b.keyboard.press("Escape");
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.insertText("z = 2; ");
  if (process.env.SHOTS) await b.screenshot({ path: `${process.env.SHOTS}/notebook-text.png` });
  check(
    await until(a, async () => (await sourceOf(a, code)) === "z = 2; print(x + y + 1)"),
    "typing in the text changes the cell, in the other tab",
    JSON.stringify(await sourceOf(a, code)),
  );
  await b.locator('[data-region="board-text-toggle"]').click();

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\ndeleting a cell while somebody types in it");
  const prose = (await kinds(a)).indexOf("markdown");
  const proseId = await cell(a, prose).getAttribute("data-cell");
  await Promise.all([
    typeAtEnd(b, prose, "notes that are being written", 30),
    (async () => {
      await a.waitForTimeout(250);
      await cell(a, prose).locator('[data-region="cell-delete"]').click();
    })(),
  ]);
  check(
    await until(a, async () => (await cellsIn(a)) === 2 && (await cellsIn(b)) === 2, 15_000),
    "the cell is gone in both tabs -- removing beats changing",
    `${await cellsIn(a)} and ${await cellsIn(b)}`,
  );
  check(
    await until(a, async () => !(await b.locator(`[data-cell="${proseId}"]`).count())),
    "and nothing of it is left behind",
  );

  // ── 8 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs moving one cell at once");
  const before = await allSources(a);
  // Each tab's own button of that cell, pressed as it is: a click by place
  // waits, or finds another cell there, once the other tab's move has come.
  const ups = await Promise.all([a, b].map((page) => cell(page, 1).locator('[data-region="cell-up"]').elementHandle()));
  await Promise.all(ups.map((up) => up.evaluate((button) => button.click())));
  check(
    await until(a, async () => {
      const [inA, inB] = [await allSources(a), await allSources(b)];
      return JSON.stringify(inA) === JSON.stringify(inB) && inA.length === 2 && inA[0] === before[1];
    }),
    "it moved once, in both tabs",
    JSON.stringify(await allSources(a)),
  );

  // ── 9 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file");
  await a.waitForTimeout(2500);
  const final = await parsed();
  const ids = (final?.cells ?? []).map((one) => one.id);
  check(
    final !== undefined && final.nbformat === 4 && new Set(ids).size === ids.length && ids.length === 2,
    "the stored file is one notebook, two cells, unique ids",
    ids.join(", "),
  );
  check(
    JSON.stringify((final?.cells ?? []).map((one) => one.source.join(""))) === JSON.stringify(await allSources(b)),
    "and it says what both tabs show",
  );
  check(
    (final?.cells ?? []).every((one) => (one.cell_type === "code") === Array.isArray(one.outputs)),
    "with outputs on code cells and only on code cells",
  );
  if (process.env.SHOTS) await a.screenshot({ path: `${process.env.SHOTS}/notebook.png` });
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  console.log("\nthe file on the server:\n" + (await stored(NAME)));
} finally {
  await browser.close();
}
process.exit(finish());
