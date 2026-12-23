/**
 * The tutor with two files side by side, for real: a real model, the real
 * chat, the dock split in two. Every file on screen goes with a question
 * (`files_on_screen`), and a tool that acts on a board or a document names
 * the one it means (`file_path`): with none, the only one of its kind on
 * screen, else the focused one (`resolve_file_path` in
 * `backend/llms/tutor/screen.py`, `resolveFilePath` in
 * `frontend/src/lib/tutor/screen-files.ts`).
 *
 *   1. a board beside a flashcard deck, the BOARD focused: asked to fix a
 *      wrong card, the tutor offers its change to the DECK -- the card names
 *      the deck, Apply changes the deck, and the board is untouched
 *   2. two boards side by side, the RIGHT one focused: asked to put a note
 *      on the LEFT one, it names the left board, and the note lands there
 *
 * The dock is split as a person splits it: a tab dragged to the right edge
 * of its own panel. Under automation a board's tab does not finish that drop
 * (the drag stalls over the canvas), so for two boards a plain file's tab is
 * dragged instead and the second board is opened into the new panel.
 *
 * Needs the stack up and a real model key in the backend. Answers vary, so
 * the checks are on what the question sent, where each card says its change
 * goes, and what the FILES hold.
 *
 *   node e2e/browser/tutor-side-by-side.mjs
 */
import { ask } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("sidebyside", { tabs: 2 });
const [a, b] = pages;
const BOARD = `scratch-${stamp}.board`;
const DECK = `capitals-${stamp}.cards`;
const LEFT = `left-${stamp}.board`;
const RIGHT = `right-${stamp}.board`;
const PLAIN = `plain-${stamp}.py`;

const card = (id, front, back) => ({ id, front, back, hint: "", box: 1, seen: 0, missed: 0, by: "" });
const deck = {
  title: "Capitals",
  about: "",
  cards: [
    card("fr", "What is the capital of France?", "Paris"),
    card("au", "What is the capital of Australia?", "Sydney"),
    card("jp", "What is the capital of Japan?", "Tokyo"),
  ],
};

const json = async (name) => {
  try {
    return JSON.parse((await stored(name)) ?? "");
  } catch {
    return undefined;
  }
};
const shapes = async (name) => Object.values((await json(name))?.records ?? {}).filter((one) => one.typeName === "shape");

/** Every question each page sends, as it went. */
const sent = new Map(pages.map((page) => [page, []]));
for (const page of pages)
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/workspaces\/[^/]+\/chat$/.test(request.url()))
      sent.get(page).push(JSON.parse(request.postData() ?? "{}"));
  });

/**
 * Drag the tab named `name` to the right edge of the panel it is in, as a
 * person splits the dock: the panel goes to a group of its own, on the right.
 * Dockview's tabs are dragged with the browser's own drag and drop.
 */
const splitRight = async (page, name) => {
  const tab = page.locator(".dv-tab", { hasText: name }).first();
  const groups = () => page.locator(".dv-groupview").count();
  const before = await groups();
  const content = page.locator(".dv-groupview:visible .dv-content-container").first();
  const box = await content.boundingBox();
  await tab.dragTo(content, { targetPosition: { x: box.width - 12, y: box.height / 2 } });
  return until(page, async () => (await groups()) > before, 10_000);
};

/** The dock panel whose tabs include `name`'s. */
const panelOf = (page, name) => page.locator(".dv-groupview", { has: page.locator(".dv-tab", { hasText: name }) });

/** Worked steps on the board `name`, showing now, a line each. */
const addSteps = async (page, name, lines) => {
  const panel = panelOf(page, name);
  await panel.locator('[data-testid="board-add-steps"]:visible').first().click();
  const latex = (n) => panel.locator('[data-region="step-latex"]:visible').nth(n);
  await until(page, () => latex(0).isVisible());
  await latex(0).click();
  for (const [n, line] of lines.entries()) {
    if (n > 0) await page.keyboard.press("Enter");
    await page.keyboard.type(line, { delay: 25 });
  }
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
};

/** Open a board and wait until it is drawn and stored. */
const openBoard = async (page, name) => {
  await open(page, name);
  await until(page, async () => (await stored(name))?.includes("document:document"), 20_000);
  await page.locator('[data-region="board"] .tl-canvas:visible').first().waitFor({ timeout: 30_000 });
};

/** Click empty canvas on the board whose tab is `name`'s, so it is the panel in focus. */
const focusBoard = async (page, name) => {
  const canvas = panelOf(page, name).locator('[data-region="board"] .tl-canvas').first();
  const box = await canvas.boundingBox();
  await canvas.click({ position: { x: box.width / 2, y: box.height - 60 } });
  await page.keyboard.press("Escape");
};

/** What one question sent: each file on screen as `path:kind`, and the one in focus. */
const screenOf = (question) => ({
  files: (question?.files_on_screen ?? []).map((one) => `${one.path}:${one.editor?.kind}`).sort(),
  focused: question?.focused_path,
});

try {
  await create(DECK, `${JSON.stringify(deck, null, 2)}\n`);
  await create(BOARD, "");
  await create(LEFT, "");
  await create(RIGHT, "");
  await create(PLAIN, "print('a plain file to drop a tab on')\n");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\na board beside a deck, the board focused: a change to the deck");
  await openBoard(a, BOARD);
  await addSteps(a, BOARD, ["2x + 3 = 7", "2x = 4", "x = 2"]);
  await until(a, async () => (await shapes(BOARD)).some((one) => one.type === "steps"), 20_000);
  await open(a, DECK);
  await a.locator('[data-region="deck"]:visible').first().waitFor({ timeout: 30_000 });
  check(await splitRight(a, DECK), "the deck is dragged beside the board");
  check(
    await until(
      a,
      async () =>
        (await a.locator('[data-region="board"] .tl-canvas:visible').count()) === 1 &&
        (await a.locator('[data-region="deck"]:visible').count()) >= 1,
      10_000,
    ),
    "both are on screen",
  );
  await focusBoard(a, BOARD);
  const boardBefore = JSON.stringify((await shapes(BOARD)).map((one) => [one.id, one.props]));

  await ask(a, "One card in my flashcard deck has the wrong answer. Please fix that card's answer in the deck.");
  const question = screenOf(sent.get(a).at(-1));
  console.log("  sent:", JSON.stringify(question));
  check(
    question.files.includes(`${BOARD}:board`) && question.files.includes(`${DECK}:cards`),
    "the question names both files on screen, each by its kind",
    JSON.stringify(question.files),
  );
  check(question.focused === BOARD, "with the board in focus", question.focused);
  const offered = a.locator('[data-region="tool-proposal"][data-tool="edit_document"]');
  check(await until(a, async () => (await offered.count()) >= 1, 30_000), "it offers a change to the deck as a card");
  check((await offered.first().getAttribute("data-path")) === DECK, "the card names the deck, not the focused board", await offered.first().getAttribute("data-path"));
  for (let n = 0; n < 4 && (await a.locator('[data-region="tool-proposal"][data-state="offered"]').count()) > 0; n++) {
    await a.locator('[data-region="tool-proposal"][data-state="offered"]').first().locator('[data-region="proposal-apply"]').click();
    await a.waitForTimeout(400);
  }
  const australia = async () => ((await json(DECK))?.cards ?? []).find((one) => one.id === "au")?.back ?? "";
  check(await until(a, async () => /canberra/i.test(await australia()), 60_000), "Apply changes the deck", await australia());
  check(
    JSON.stringify((await shapes(BOARD)).map((one) => [one.id, one.props])) === boardBefore,
    "and the board is as it was",
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\ntwo boards side by side, the right one focused: a note on the left one");
  await openBoard(b, LEFT);
  await addSteps(b, LEFT, ["3x - 1 = 8", "3x = 9", "x = 4"]);
  await until(b, async () => (await shapes(LEFT)).some((one) => one.type === "steps"), 20_000);
  await open(b, PLAIN);
  await b.locator(".monaco-editor:visible").first().waitFor({ timeout: 30_000 });
  check(await splitRight(b, PLAIN), "a plain file is dragged beside the left board");
  // A file opened now opens in the panel in focus: the new one, on the right.
  await openBoard(b, RIGHT);
  await addSteps(b, RIGHT, ["x + 1 = 3", "x = 2"]);
  await until(b, async () => (await shapes(RIGHT)).some((one) => one.type === "steps"), 20_000);
  check(
    await until(b, async () => (await b.locator('[data-region="board"] .tl-canvas:visible').count()) === 2, 10_000),
    "both boards are on screen",
  );
  await focusBoard(b, RIGHT);
  const rightBefore = (await shapes(RIGHT)).length;

  await ask(
    b,
    `On the board ${LEFT} (not the one I'm working on), add a short sticky note next to my worked steps saying which line is wrong.`,
  );
  const second = screenOf(sent.get(b).at(-1));
  console.log("  sent:", JSON.stringify(second));
  check(
    second.files.includes(`${LEFT}:board`) && second.files.includes(`${RIGHT}:board`),
    "the question names both boards",
    JSON.stringify(second.files),
  );
  check(second.focused === RIGHT, "with the right one in focus", second.focused);
  const toBoard = b.locator('[data-region="tool-proposal"][data-tool="edit_document"]');
  check(await until(b, async () => (await toBoard.count()) >= 1, 30_000), "it offers a note as a card");
  check((await toBoard.first().getAttribute("data-path")) === LEFT, "the card names the left board", await toBoard.first().getAttribute("data-path"));
  for (let n = 0; n < 4 && (await b.locator('[data-region="tool-proposal"][data-state="offered"]').count()) > 0; n++) {
    await b.locator('[data-region="tool-proposal"][data-state="offered"]').first().locator('[data-region="proposal-apply"]').click();
    await b.waitForTimeout(400);
  }
  check(
    await until(b, async () => (await shapes(LEFT)).some((one) => one.type !== "steps"), 60_000),
    "Apply puts it on the left board",
    JSON.stringify((await shapes(LEFT)).map((one) => one.type)),
  );
  check((await shapes(RIGHT)).length === rightBefore, "and nothing on the right one");

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} catch (error) {
  check(false, "no exception", error.message.split("\n")[0]);
} finally {
  await browser.close();
}
process.exit(finish());
