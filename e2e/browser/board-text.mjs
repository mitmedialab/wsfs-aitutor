/**
 * A whiteboard is its file's JSON text, in two tabs.
 *
 * A `.board` file is drawn by tldraw, and what tldraw draws is the file's
 * shared text -- one record per line -- in the file's ordinary room. So the
 * claims, end to end, in the real app:
 *
 *   1. a new, empty `.board` file opens as a board, and is written as one
 *   2. drawing a shape writes its record into the text -- and the server
 *      STORES it, as a version of the file
 *   3. the other tab draws the same shape, and each draws the other's cursor
 *   4. the board's text can be shown beside it, and is the records
 *   5. editing that text changes the drawing, in the other tab
 *   6. moving a shape rewrites its numbers in the text and nothing else
 *   7. text that does not parse is said, and the drawing keeps the shape
 *      as it was; fixing the text lets go
 *   8. both tabs moving one shape at once end on the same place
 *   9. with the board still open, digits typed into code are the code's
 *
 *   node e2e/browser/board-text.mjs      # from the repo root, with ./dev.sh up
 */
import { launch, newContext, enroll, enter, editorText, openFile, APP } from "./agent.mjs";

/** Open a board from the explorer. Not `openFile`: a board has no text editor until asked for one. */
const openBoard = (page, name) => page.getByRole("treeitem", { name, exact: true }).click({ timeout: 30_000 });

const stamp = Date.now().toString(36);
const NAME = `sketch-${stamp}.board`;

const checks = [];
const check = (ok, what, detail = "") => {
  checks.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${detail ? ` -- ${detail}` : ""}`);
};
const until = async (page, predicate, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate().catch(() => false)) return true;
    if (Date.now() > deadline) return false;
    await page.waitForTimeout(150);
  }
};

const browser = await launch();
try {
  const email = `board-${stamp}@example.edu`;
  const context = await newContext(browser);
  const first = await context.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await first.waitForTimeout(1500);
  await first.close();
  enroll(email);

  let authorization;
  let workspace;
  await context.route(/\/workspaces\/[^/]+\/(transactions|initialize)$/, async (route) => {
    authorization ??= route.request().headers().authorization;
    workspace ??= route.request().url().match(/\/workspaces\/([^/]+)\//)[1];
    await route.continue();
  });
  const errors = [];

  const a = await enter(context, { email, activity: "week-1-python" });
  a.on("pageerror", (error) => errors.push(`A: ${error.message}`));
  await a.waitForTimeout(2500);
  const api = () => `/backend/wsfs/workspaces/${workspace}`;

  // A new board is an empty file, made the way any client makes one.
  const created = await a.evaluate(
    async ({ api, authorization, name }) => {
      const uuid7 = () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        const ms = BigInt(Date.now());
        for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
        bytes[6] = (bytes[6] & 0x0f) | 0x70;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const response = await fetch(`${api}/transactions`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          op: "create",
          transaction: uuid7(),
          id: uuid7(),
          type: "file",
          name,
          parent: null,
          content: { type: "text", content: "" },
        }),
      });
      return response.status;
    },
    { api: api(), authorization, name: NAME },
  );
  check(created === 200, "an empty .board file was created", `status ${created}`);

  const onServer = () =>
    a.evaluate(
      async ({ api, authorization, name }) => {
        const tree = await (
          await fetch(`${api}/initialize`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ outbox: [] }),
          })
        ).json();
        const entry = tree.entries.find((one) => one.name === name);
        const held = await (await fetch(`${api}/entries/${entry.id}/content`, { headers: { authorization } })).json();
        return held.content ?? "";
      },
      { api: api(), authorization, name: NAME },
    );
  const stored = async () => {
    try {
      return JSON.parse(await onServer());
    } catch {
      return undefined;
    }
  };
  const shapesIn = (board) => Object.values(board?.records ?? {}).filter((record) => record.typeName === "shape");

  // ── 1. It opens as a board, and is written as one ────────────────────────
  console.log("\nopening a new, empty board");
  await a.waitForFunction(
    (name) =>
      [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some(
        (el) => el.getAttribute("aria-label") === name,
      ),
    NAME,
    { timeout: 30_000 },
  );
  await openBoard(a, NAME);
  const canvas = (page) => page.locator('[data-region="board"] .tl-canvas').first();
  check(await until(a, () => canvas(a).isVisible(), 30_000), "the board is drawn");
  check(
    await until(a, async () => (await stored())?.records?.["document:document"] !== undefined, 20_000),
    "and the empty file now holds a board -- stored, one record per line",
    (await onServer()).split("\n").length + " lines",
  );

  // ── 2. Drawing writes a record, and it is stored ──────────────────────────
  console.log("\ndrawing a rectangle");
  const box = await canvas(a).boundingBox();
  const drag = async (page, from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let n = 1; n <= 8; n++) await page.mouse.move(from.x + ((to.x - from.x) * n) / 8, from.y + ((to.y - from.y) * n) / 8);
    await page.mouse.up();
  };
  // Empty canvas, clear of tldraw's own menus at the edges -- to give the board the keyboard.
  await canvas(a).click({ position: { x: box.width / 2, y: box.height - 140 } });
  await a.keyboard.press("r");
  await drag(a, { x: box.x + 200, y: box.y + 200 }, { x: box.x + 360, y: box.y + 300 });
  await a.keyboard.press("Escape");
  check(
    await until(a, async () => shapesIn(await stored()).length === 1, 20_000),
    "the rectangle's record is in the file on the server",
    shapesIn(await stored())[0]?.type,
  );
  const shape = shapesIn(await stored())[0];

  // ── 3. The other tab draws it ─────────────────────────────────────────────
  console.log("\na second tab");
  const b = await enter(context, { email, activity: "week-1-python" });
  b.on("pageerror", (error) => errors.push(`B: ${error.message}`));

  await openBoard(b, NAME);
  check(await until(b, () => canvas(b).isVisible(), 30_000), "the second tab draws the board");
  const shapeIn = (page) => page.locator(`[data-region="board"] .tl-shape[data-shape-id="${shape?.id}"]`);
  check(await until(b, async () => (await shapeIn(b).count()) === 1), "with the first tab's rectangle on it");

  // ── Each sees the other's cursor ─────────────────────────────────────────
  const cursorIn = async (page) => {
    const [one, area] = [await page.locator(".tl-collaborator__cursor").first().boundingBox({ timeout: 500 }).catch(() => null), await canvas(page).boundingBox()];
    return one && { x: Math.round(one.x - area.x), y: Math.round(one.y - area.y) };
  };
  for (const [from, to, name] of [[a, b, "A"], [b, a, "B"]]) {
    const area = await canvas(from).boundingBox();
    await from.mouse.move(area.x + 420, area.y + 320, { steps: 5 });
    await until(to, async () => (await cursorIn(to)) !== null, 10_000);
    const first = await cursorIn(to);
    await from.mouse.move(area.x + 520, area.y + 380, { steps: 5 });
    const isFollowed = await until(to, async () => {
      const now = await cursorIn(to);
      return first && now && Math.abs(now.x - first.x - 100) < 5 && Math.abs(now.y - first.y - 60) < 5;
    }, 10_000);
    check(isFollowed, `${name}'s cursor is drawn on the other's board, and follows`, `${JSON.stringify(first)} -> ${JSON.stringify(await cursorIn(to))}`);
  }

  // ── 4. Its text, beside it ────────────────────────────────────────────────
  console.log("\nthe board's text");
  await b.locator('[data-region="board-text-toggle"]').click();
  /** What the board's text editor shows. Monaco draws a space as a non-breaking one. */
  const textOf = (page) =>
    page
      .locator('[data-region="board-text"] .view-lines')
      .first()
      .innerText()
      .then((text) => text.replace(/\u00a0/g, " "))
      .catch(() => "");
  /**
   * Put the text cursor on `needle` the way a person would: Find, Enter,
   * Escape -- which leaves the match selected.
   */
  const find = async (page, needle) => {
    // The editor's own box: `.view-lines` is as wide as the longest line, and
    // once scrolled sideways its middle can be under the board.
    await page.locator('[data-region="board-text"] .monaco-editor').first().click({ position: { x: 60, y: 12 } });
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+f");
    await page.keyboard.insertText(needle);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
  };
  check(
    await until(b, async () => (await textOf(b)).includes(`"${shape?.id}": {`)),
    "shows the records, one per line",
  );

  // ── 5. Editing the text changes the drawing, in the other tab ─────────────
  console.log("\nediting the text");
  const colorBefore = shape?.props?.color;
  // The rectangle's color, as a person would change it: find it, select the word, type.
  await find(b, `"color":"${colorBefore}"`);
  await b.keyboard.press("ArrowRight");
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.press("Shift+Control+ArrowLeft");
  await b.keyboard.insertText("red");
  check(
    await until(a, async () => (await stored()) && shapesIn(await stored())[0]?.props?.color === "red", 20_000),
    "the text edit is stored",
    `${colorBefore} -> ${shapesIn(await stored())[0]?.props?.color}`,
  );
  const strokeOf = (page) =>
    shapeIn(page)
      .locator("path")
      .first()
      .evaluate((path) => getComputedStyle(path).stroke || path.getAttribute("stroke"))
      .catch(() => "");
  check(
    await until(a, async () => /224|e03131|red/i.test(await strokeOf(a))),
    "and the first tab draws it red",
    await strokeOf(a),
  );

  // ── 6. Moving it rewrites its numbers and nothing else ────────────────────
  console.log("\nmoving the rectangle");
  const before = await onServer();
  const placed = await shapeIn(a).boundingBox();
  await a.keyboard.press("v");
  await drag(a, { x: placed.x + placed.width / 2, y: placed.y + 5 }, { x: placed.x + placed.width / 2 + 60, y: placed.y + 45 });
  check(
    await until(a, async () => shapesIn(await stored())[0]?.x !== shape?.x, 20_000),
    "the move is stored",
    `x ${shape?.x} -> ${shapesIn(await stored())[0]?.x}`,
  );
  const after = await onServer();
  const changedLines = after.split("\n").filter((line, n) => line !== before.split("\n")[n]);
  check(
    changedLines.length === 1 && changedLines[0].includes(`"${shape?.id}"`),
    "only that record's line changed",
    `${changedLines.length} line(s)`,
  );
  check(
    await until(b, async () => (await textOf(b)).includes(`"x":${shapesIn(await stored())[0]?.x}`)),
    "and the second tab's text says where it went",
  );

  // ── 7. Text that does not parse ───────────────────────────────────────────
  console.log("\nbreaking the text");
  // A stray word typed into the rectangle's record.
  await find(b, '"y":');
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.insertText("oops ");
  check(
    await until(a, () => a.locator('[data-region="board-text-problem"]').isVisible()),
    "the first tab says the shape is being edited as text",
    await a.locator('[data-region="board-text-problem"]').innerText().catch(() => ""),
  );
  check((await shapeIn(a).count()) === 1, "and still draws it");
  await find(b, "oops ");
  await b.keyboard.press("Backspace");
  check(
    await until(a, async () => !(await a.locator('[data-region="board-text-problem"]').isVisible())),
    "fixing the text lets go of it",
  );

  // ── 8. Both tabs move it at once ──────────────────────────────────────────
  console.log("\nboth tabs move the rectangle at the same moment");
  await b.locator('[data-region="board-text-toggle"]').click();
  await b.waitForTimeout(500);
  const [inA, inB] = [await shapeIn(a).boundingBox(), await shapeIn(b).boundingBox()];
  await b.keyboard.press("Escape");
  const areaB = await canvas(b).boundingBox();
  await canvas(b).click({ position: { x: areaB.width / 2, y: areaB.height - 140 } });
  await b.keyboard.press("v");
  await Promise.all([
    drag(a, { x: inA.x + inA.width / 2, y: inA.y + 5 }, { x: inA.x + inA.width / 2 - 80, y: inA.y + 5 }),
    drag(b, { x: inB.x + inB.width / 2, y: inB.y + 5 }, { x: inB.x + inB.width / 2 + 80, y: inB.y + 85 }),
  ]);
  await a.waitForTimeout(3000);
  const positionIn = async (page) => {
    const one = await shapeIn(page).boundingBox();
    const area = await canvas(page).boundingBox();
    return one && area ? `${Math.round(one.x - area.x)},${Math.round(one.y - area.y)}` : "";
  };
  check(
    await until(a, async () => (await positionIn(a)) === (await positionIn(b)) && (await positionIn(a)) !== "", 15_000),
    "both tabs end with it in the same place",
    `A ${await positionIn(a)}, B ${await positionIn(b)}`,
  );
  const final = await onServer();
  let parses = true;
  try {
    JSON.parse(final);
  } catch {
    parses = false;
  }
  check(parses && shapesIn(JSON.parse(final)).length === 1, "and the stored file is one clean board with one rectangle");

  // ── 9. The keys are the code's when code has them ─────────────────────────
  console.log("\ntyping into code, the board open in another tab");
  await openFile(a, "main.py");
  await a.locator(".monaco-editor:visible").first().click();
  await a.keyboard.press("Control+Home");
  // Key by key: `insertText`, as above, presses none for the board to take.
  await a.keyboard.type("x = 12345 + 67890\n", { delay: 20 });
  check(await until(a, async () => (await editorText(a)).includes("x = 12345 + 67890"), 5_000), "every digit is typed");

  if (process.env.SHOTS) {
    await b.locator('[data-region="board-text-toggle"]').click();
    await b.waitForTimeout(800);
    await b.screenshot({ path: `${process.env.SHOTS}/board-text.png` });
  }

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  console.log("\nfinal text on the server:\n" + final);
} finally {
  await browser.close();
}

const passed = checks.filter(Boolean).length;
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(passed === checks.length ? 0 : 1);
