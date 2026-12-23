/**
 * The board's math tools, with a group in them: three tabs, one worked-steps
 * shape and one number line, everybody working at once.
 *
 * Worked steps check each line against the one before (✓ ✗ ⚠ ?); a number
 * line has points and intervals, each said as an inequality and in interval
 * notation. Both are shapes in a `.board` file -- the file's JSON text -- so
 * what three people do at once has to come out as one board, holding
 * everybody's work. The claims, end to end, in the real app:
 *
 *   1. a student writes a derivation; the line that breaks it is marked ✗
 *      with what is wrong, and the stored file holds the lines
 *   2. the other two tabs see the same lines and the same marks
 *   3. two students type into ONE line's reason at the same time while a
 *      third fixes the wrong line: both typists' every character is in the
 *      stored file, the fix is there, and every tab now marks it ✓
 *   4. three students add to one number line at once -- two points and a
 *      ray -- and then label one point while another toggles open: all of
 *      it is stored, and each tab says the ray as `x ≥ −1` and `[−1, ∞)`
 *   5. both drag one point at once: every tab ends with it in one place
 *   6. the stored file parses, and no tab threw
 *
 *   node e2e/browser/math-tools.mjs                 # from the repo root, with ./dev.sh up
 *   SHOTS=/some/dir node e2e/browser/math-tools.mjs # and keep screenshots
 */

import { launch, newContext, enroll, enter, APP } from "./agent.mjs";

const stamp = Date.now().toString(36);
const NAME = `math-${stamp}.board`;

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
/** Whether `small`'s characters are in `big`, in order -- a typist's text, with somebody else's typed in between. */
const within = (small, big) => {
  let at = 0;
  for (const char of big) if (char === small[at]) at++;
  return at === small.length;
};

const browser = await launch();
try {
  const email = `math-${stamp}@example.edu`;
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
  const shapeOf = (board, type) => Object.values(board?.records ?? {}).find((record) => record.typeName === "shape" && record.type === type);
  /** The stored steps, in order, as `latex | why`. */
  const storedSteps = async () =>
    Object.values(shapeOf(await stored(), "steps")?.props?.steps ?? {})
      .filter((one) => one.gone !== true)
      .sort((x, y) => (x.index < y.index ? -1 : x.index > y.index ? 1 : 0))
      .map((one) => ({ latex: one.text, why: one.why?.text ?? "" }));

  const openBoard = async (page) => {
    await page.waitForFunction(
      (name) =>
        [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some(
          (el) => el.getAttribute("aria-label") === name,
        ),
      NAME,
      { timeout: 30_000 },
    );
    await page.getByRole("treeitem", { name: NAME, exact: true }).click({ timeout: 30_000 });
  };
  const canvas = (page) => page.locator('[data-region="board"] .tl-canvas').first();
  const marksIn = (page) =>
    page.locator('[data-region="steps"] [data-region="step-mark"]').evaluateAll((all) => all.map((one) => one.dataset.mark));
  const shapeIn = (page, id) => page.locator(`[data-region="board"] .tl-shape[data-shape-id="${id}"]`);
  /** Into a shape's editing, as a person gets there: a double-click on it. */
  const editIn = async (page, id) => {
    const box = await shapeIn(page, id).boundingBox();
    await page.mouse.dblclick(box.x + box.width / 2, box.y + 14);
  };

  // ── 1. A derivation, with a wrong line ────────────────────────────────────
  console.log("\nA writes a derivation");
  await openBoard(a);
  check(await until(a, () => canvas(a).isVisible(), 30_000), "the board is drawn");
  await until(a, async () => (await stored())?.records?.["document:document"] !== undefined, 20_000);
  await a.locator('[data-testid="board-add-steps"]').click();
  const latexField = (page, n) => page.locator('[data-region="step-latex"]').nth(n);
  check(await until(a, () => latexField(a, 0).isVisible()), "the steps shape opens for editing");
  await latexField(a, 0).click();
  for (const [n, line] of ["2x + 3 = 7", "2x = 4", "x = 3"].entries()) {
    if (n > 0) await a.keyboard.press("Enter");
    await a.keyboard.type(line, { delay: 25 });
  }
  check(
    await until(a, async () => (await marksIn(a)).join() === "given,ok,wrong"),
    "the line that breaks it is marked ✗",
    (await marksIn(a)).join(" "),
  );
  const note = await a.locator('[data-region="step-note"]').first().innerText().catch(() => "");
  check(/solution/.test(note), "and says what is wrong", note);
  check(
    await until(a, async () => (await storedSteps()).map((one) => one.latex).join(" ; ") === "2x + 3 = 7 ; 2x = 4 ; x = 3", 20_000),
    "the stored file holds the three lines",
  );
  const stepsId = shapeOf(await stored(), "steps")?.id;

  // ── 2. Two more students ──────────────────────────────────────────────────
  console.log("\nB and C open the board");
  const b = await enter(context, { email, activity: "week-1-python" });
  b.on("pageerror", (error) => errors.push(`B: ${error.message}`));
  const c = await enter(context, { email, activity: "week-1-python" });
  c.on("pageerror", (error) => errors.push(`C: ${error.message}`));
  for (const page of [b, c]) await openBoard(page);
  for (const [name, page] of [["B", b], ["C", c]])
    check(
      await until(page, async () => (await marksIn(page)).join() === "given,ok,wrong", 30_000),
      `${name} sees the lines and the same marks`,
    );

  // ── 3. Two type one reason at once; a third fixes the wrong line ──────────
  console.log("\nA and B type into line 2's reason at once; C fixes line 3");
  for (const page of [b, c]) await editIn(page, stepsId);
  for (const page of [b, c]) await until(page, () => latexField(page, 2).isVisible());
  const whyField = (page, n) => page.locator('[data-region="step-why"]').nth(n);
  const [typedA, typedB] = ["subtract 3", "BOTH SIDES"];
  await whyField(a, 1).click();
  await whyField(b, 1).click();
  await latexField(c, 2).click();
  await c.keyboard.press("Control+a");
  await Promise.all([
    a.keyboard.type(typedA, { delay: 40 }),
    b.keyboard.type(typedB, { delay: 45 }),
    c.keyboard.type("x = 2", { delay: 50 }),
  ]);
  await a.waitForTimeout(2500);
  const settled = await until(
    a,
    async () => {
      const steps = await storedSteps();
      return steps[1]?.why.length === typedA.length + typedB.length && steps[2]?.latex === "x = 2";
    },
    20_000,
  );
  const steps = await storedSteps();
  const why = steps[1]?.why ?? "";
  check(settled && within(typedA, why) && within(typedB, why), "both typists' every character is in the stored reason", JSON.stringify(why));
  const lost = typedA.length + typedB.length - why.length;
  check(lost === 0, "none lost", `${typedA.length + typedB.length} typed, ${why.length} kept`);
  check(steps[2]?.latex === "x = 2", "and C's fix is stored", JSON.stringify(steps.map((one) => one.latex)));
  for (const [name, page] of [["A", a], ["B", b], ["C", c]])
    check(await until(page, async () => (await marksIn(page)).join() === "given,ok,ok"), `${name} marks the fixed line ✓`, (await marksIn(page)).join(" "));
  // A tab hears of a change by another way than the file is saved by, and on a busy machine it can hear last.
  const shown = () => Promise.all([a, b, c].map((page) => whyField(page, 1).inputValue().catch(() => "")));
  check(
    await until(a, async () => (await shown()).every((one) => one === why)),
    "and every tab's field shows the merged reason",
    JSON.stringify(await shown()),
  );

  if (process.env.SHOTS) await b.screenshot({ path: `${process.env.SHOTS}/math-tools-steps.png` });

  // ── 4. A number line, three at once ───────────────────────────────────────
  console.log("\na number line: two points and a ray, added at once");
  for (const page of [a, b, c]) await page.keyboard.press("Escape");
  await a.waitForTimeout(400);
  await a.locator('[data-testid="board-add-numberline"]').click();
  check(
    await until(a, async () => shapeOf(await stored(), "numberline") !== undefined, 20_000),
    "the number line is stored",
  );
  const lineId = shapeOf(await stored(), "numberline")?.id;
  for (const page of [b, c]) await until(page, async () => (await shapeIn(page, lineId).count()) === 1, 20_000);
  for (const page of [b, c]) await editIn(page, lineId);
  const svgOf = (page) => page.locator('[data-region="numberline"] svg').first();
  for (const page of [a, b, c]) await until(page, () => page.locator('[data-region="numberline-mode-point"]').isVisible());
  /** Where `v` is on a tab's line (min -5, max 5, 520 wide, 28 in from each end), in the page. */
  const at = async (page, v) => {
    const box = await svgOf(page).boundingBox();
    const zoom = box.width / 520;
    return { x: box.x + (28 + ((v + 5) / 10) * (520 - 56)) * zoom, y: box.y + 52 * zoom };
  };
  await c.locator('[data-region="numberline-mode-interval"]').click();
  const [pA, pB, from, beyond] = [await at(a, 3), await at(b, -2), await at(c, -1), await at(c, 6.2)];
  await Promise.all([
    a.mouse.click(pA.x, pA.y),
    b.mouse.click(pB.x, pB.y),
    (async () => {
      await c.mouse.move(from.x, from.y);
      await c.mouse.down();
      for (let n = 1; n <= 10; n++) await c.mouse.move(from.x + ((beyond.x - from.x) * n) / 10, from.y);
      await c.mouse.up();
    })(),
  ]);
  // B labels its point (still selected) while A toggles its own open.
  await b.locator('[data-region="numberline-label"]').click();
  await Promise.all([
    b.keyboard.type("boundary", { delay: 40 }),
    a.mouse.dblclick(pA.x, pA.y),
  ]);
  await a.waitForTimeout(2500);
  const lineNow = async () => {
    const props = shapeOf(await stored(), "numberline")?.props ?? {};
    const points = Object.values(props.points ?? {}).filter((one) => one.gone !== true).sort((x, y) => x.x - y.x);
    const intervals = Object.values(props.intervals ?? {}).filter((one) => one.gone !== true);
    return { points, intervals };
  };
  check(
    await until(a, async () => {
      const { points, intervals } = await lineNow();
      return points.length === 2 && intervals.length === 1 && points[0].text === "boundary" && points[1].open === true && intervals[0].to === null;
    }, 20_000),
    "both points, the label, the open circle and the ray are all stored",
    JSON.stringify(await lineNow()),
  );
  const { points, intervals } = await lineNow();
  check(
    points[0]?.x === -2 && points[1]?.x === 3 && intervals[0]?.from === -1,
    "each where it was put",
    `points ${points.map((one) => one.x)} ray from ${intervals[0]?.from}`,
  );
  // An SVG <text>: it has no innerText.
  const caption = (page) => page.locator('[data-region="numberline-caption"]').first().textContent().catch(() => "");
  for (const [name, page] of [["A", a], ["B", b], ["C", c]])
    check(
      await until(page, async () => /x ≥ −1/.test(await caption(page)) && /\[−1, ∞\)/.test(await caption(page))),
      `${name} says the ray both ways`,
      await caption(page),
    );

  // ── 5. Both drag one point at once ────────────────────────────────────────
  console.log("\nA and B drag the point at 3 at the same moment");
  const [dA, dB] = [await at(a, 3), await at(b, 3)];
  const [toA, toB] = [await at(a, 1), await at(b, 4)];
  const dragOn = async (page, start, to) => {
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    for (let n = 1; n <= 8; n++) await page.mouse.move(start.x + ((to.x - start.x) * n) / 8, start.y);
    await page.mouse.up();
  };
  await Promise.all([dragOn(a, dA, toA), dragOn(b, dB, toB)]);
  await a.waitForTimeout(2500);
  const placesIn = (page) =>
    page.locator('[data-region="numberline-point"] circle').evaluateAll((all) => all.map((one) => Math.round(Number(one.getAttribute("cx")))).sort((x, y) => x - y).join());
  check(
    await until(a, async () => {
      const [x, y, z] = await Promise.all([a, b, c].map(placesIn));
      return x === y && y === z && x !== "";
    }),
    "every tab ends with the points in the same places",
    (await Promise.all([a, b, c].map(placesIn))).join(" | "),
  );
  const moved = (await lineNow()).points.map((one) => one.x);
  check(moved.length === 2 && (moved.includes(1) || moved.includes(4)), "and the stored point is where one of them put it", moved.join(", "));

  if (process.env.SHOTS) await c.screenshot({ path: `${process.env.SHOTS}/math-tools-numberline.png` });

  // ── 6. One clean file ─────────────────────────────────────────────────────
  const final = await onServer();
  let parses = true;
  try {
    JSON.parse(final);
  } catch {
    parses = false;
  }
  check(parses, "the stored file is one clean board");
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  console.log("\nfinal text on the server:\n" + final);
} finally {
  await browser.close();
}

const passed = checks.filter(Boolean).length;
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(passed === checks.length ? 0 : 1);
