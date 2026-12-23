/**
 * The tutor and a whiteboard, for real: a real model, the real chat, a board
 * the person drew on. A question carries a line about the board -- how many
 * items of each kind -- and, the board being small, every item on it, as
 * `read_file` gives them; with handwriting on it, the picture of the board
 * taken when the person asked, the only place handwriting can be read
 * (`select_up_front` in `backend/llms/tutor/screen.py`). A large board would
 * be the line alone, read with `read_file`.
 *
 *   1. worked steps with a wrong line: asked which line is wrong, it names
 *      it, from the checker's marks in the board's items
 *   2. asked to put a note beside the steps and to fix the wrong line, it
 *      offers each as a change to the board's items (`edit_document`), and
 *      Apply makes it
 *   3. a triangle drawn by hand: asked what shape it is, it says a
 *      triangle, which only the picture shows
 *
 * Needs the stack up and a real model key in the backend. Answers vary, so
 * the checks look for a few words in them, and the tools each answer used
 * are printed.
 *
 *   node e2e/browser/tutor-board.mjs
 */
import { ask } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("tutorboard", { tabs: 1 });
const [a] = pages;
const NAME = `algebra-${stamp}.board`;

/** The tools the latest answer used, as the chat shows them. */
const toolsOfLastAnswer = () =>
  a.evaluate(() => {
    const answers = [...document.querySelectorAll('section[data-region="assistant"] [data-from="assistant"]')];
    const last = answers.at(-1);
    return [...(last?.querySelectorAll("[data-tool]") ?? [])].map((one) => one.getAttribute("data-tool"));
  });

const canvas = a.locator('[data-region="board"] .tl-canvas').first();
const shapes = async () => {
  try {
    return Object.values(JSON.parse((await stored(NAME)) ?? "").records ?? {}).filter((one) => one.typeName === "shape");
  } catch {
    return [];
  }
};

try {
  await create(NAME, "");
  await open(a, NAME);
  check(await until(a, () => canvas.isVisible(), 30_000), "the board is drawn");
  await until(a, async () => (await stored(NAME))?.includes("document:document"), 20_000);

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nworked steps, with a wrong line");
  await a.locator('[data-testid="board-add-steps"]').click();
  const latex = (n) => a.locator('[data-region="step-latex"]').nth(n);
  await until(a, () => latex(0).isVisible());
  await latex(0).click();
  for (const [n, line] of ["2x + 3 = 7", "2x = 4", "x = 3"].entries()) {
    if (n > 0) await a.keyboard.press("Enter");
    await a.keyboard.type(line, { delay: 25 });
  }
  const marks = () =>
    a.locator('[data-region="steps"] [data-region="step-mark"]').evaluateAll((all) => all.map((one) => one.dataset.mark));
  check(await until(a, async () => (await marks()).join() === "given,ok,wrong"), "the third line is marked wrong", (await marks()).join(" "));
  await a.keyboard.press("Escape");
  await a.keyboard.press("Escape");
  await until(a, async () => (await shapes()).some((one) => one.type === "steps"), 20_000);

  const stepsAnswer = await ask(a, "Which line of my worked steps is wrong? Just tell me which one, in a sentence -- don't change anything.");
  console.log("  tools:", JSON.stringify(await toolsOfLastAnswer()));
  check(/x\s*=\s*3|third|line 3|last line/i.test(stepsAnswer), "it names the wrong line", stepsAnswer.slice(0, 200));

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\na note beside them, and the wrong line put right");
  const applyAll = async () => {
    const offered = a.locator('[data-region="tool-proposal"][data-tool="edit_document"][data-state="offered"]');
    for (let n = 0; n < 4 && (await offered.count()) > 0; n++) {
      console.log("  offered:", JSON.stringify(await offered.first().locator('[data-region="proposal-lines"] li').allTextContents()));
      await offered.first().locator('[data-region="proposal-apply"]').click();
      await a.waitForTimeout(400);
    }
    const refused = await a.locator('[data-region="tool-proposal"][data-state="failed"]').count();
    check(refused === 0, "nothing it offered failed to apply");
  };
  await ask(a, "Put a sticky note next to my steps that says: check line 3");
  await applyAll();
  check(
    await until(a, async () => (await shapes()).some((one) => one.type === "note" && /line 3/i.test(JSON.stringify(one.props))), 20_000),
    "Apply puts the note on the board",
    JSON.stringify((await shapes()).map((one) => one.type)),
  );
  await ask(a, "I see it now, x should be 2. Please correct line 3 of my worked steps on the board to x = 2, and leave the other lines alone.");
  await applyAll();
  const lines = async () => {
    const steps = (await shapes()).find((one) => one.type === "steps")?.props.steps ?? {};
    return Object.values(steps).filter((one) => !one.gone).sort((x, y) => (x.index < y.index ? -1 : 1)).map((one) => one.text.replace(/\s/g, ""));
  };
  check(await until(a, async () => (await lines()).join() === "2x+3=7,2x=4,x=2", 20_000), "Apply corrects that line and no other", (await lines()).join());

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\na triangle, drawn by hand");
  const box = await canvas.boundingBox();
  // Empty canvas, clear of the steps and of tldraw's menus, to give the board the keyboard.
  await canvas.click({ position: { x: box.width / 2, y: box.height - 140 } });
  await a.keyboard.press("d");
  const corners = [
    { x: box.x + box.width * 0.6, y: box.y + 160 },
    { x: box.x + box.width * 0.75, y: box.y + 420 },
    { x: box.x + box.width * 0.45, y: box.y + 420 },
  ];
  await a.mouse.move(corners[0].x, corners[0].y);
  await a.mouse.down();
  for (const [from, to] of [
    [corners[0], corners[1]],
    [corners[1], corners[2]],
    [corners[2], corners[0]],
  ])
    for (let n = 1; n <= 12; n++) await a.mouse.move(from.x + ((to.x - from.x) * n) / 12, from.y + ((to.y - from.y) * n) / 12);
  await a.mouse.up();
  await a.keyboard.press("Escape");
  await a.keyboard.press("v");
  check(await until(a, async () => (await shapes()).some((one) => one.type === "draw"), 20_000), "the drawing is stored");

  const shapeAnswer = await ask(a, "I drew a shape by hand on my board, beside my steps. What shape is it? Answer in a word or two.");
  console.log("  tools:", JSON.stringify(await toolsOfLastAnswer()));
  check(/triangle/i.test(shapeAnswer), "it says it is a triangle", shapeAnswer.slice(0, 200));

  check(errors.length === 0, "no page errors", errors.join(" | "));
} finally {
  await browser.close();
}
finish();
