/**
 * A linear transformation, in two tabs: a `.matrix` file opens as the plane
 * it bends, and dragging, typing and the tutor's view all agree.
 *
 *   0. a new, empty `.matrix` becomes the identity, stored
 *   1. a shear opens in both tabs: det 1, "a shear", and A·v = (3, 2)
 *   2. dragging î's tip to (2, 0) in one tab writes [[2, 1], [0, 1]] once
 *      it is let go, and the other tab shows det 2
 *   3. typing an entry in the other tab writes it, and the first follows
 *   4. both tabs type in the notes at once: both sentences are kept
 *   5. a vector added in one tab is in the other, and its image is drawn
 *   6. what the tutor would be told says what the panel says
 *
 *   node e2e/browser/matrix.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("matrix", { tabs: 2 });
const [a, b] = pages;
const NAME = `shear-${stamp}.matrix`;
const SHEAR = {
  title: "A shear",
  notes: "",
  matrix: [
    [1, 1],
    [0, 1],
  ],
  vectors: [{ id: "v", label: "v", x: 1, y: 2, by: "" }],
};

const parsed = async (name = NAME) => {
  try {
    return JSON.parse((await stored(name)) ?? "");
  } catch {
    return undefined;
  }
};
const det = (page) => page.locator('[data-region="matrix-det"]').innerText().catch(() => "");
const kind = (page) => page.locator(".kind").innerText().catch(() => "");
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

/** Where a point of the plane is on screen: the view's viewBox is -5..5, y up. */
const onScreen = async (page, [x, y]) => {
  const box = await page.locator('[data-region="plane"]').boundingBox();
  const side = Math.min(box.width, box.height);
  return [box.x + box.width / 2 + (x * side) / 10, box.y + box.height / 2 - (y * side) / 10];
};
const dragTo = async (page, grip, point) => {
  const handle = await grip.boundingBox();
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  const [tx, ty] = await onScreen(page, point);
  await page.mouse.move(tx, ty, { steps: 12 });
  await page.mouse.up();
};

try {
  // ── 0 ───────────────────────────────────────────────────────────────────
  const EMPTY = `new-${stamp}.matrix`;
  await create(EMPTY, "");
  await open(a, EMPTY);
  await a.locator('[data-region="matrix"]').waitFor({ timeout: 30_000 });
  const begun = await until(a, async () => same((await parsed(EMPTY))?.matrix, [[1, 0], [0, 1]]), 20_000);
  check(begun, "0. an empty file becomes the identity", JSON.stringify(await parsed(EMPTY)));

  // ── 1 ───────────────────────────────────────────────────────────────────
  await create(NAME, `${JSON.stringify(SHEAR, null, 2)}\n`);
  await open(a, NAME);
  await open(b, NAME);
  for (const page of [a, b]) await page.locator('[data-region="matrix-det"]').waitFor({ timeout: 30_000 });
  const image = await a.locator('[data-region="vector-row"][data-id="v"] .image').innerText();
  check(
    (await det(a)) === "1" && (await det(b)) === "1" && (await kind(a)).includes("a shear") && image.includes("(3, 2)"),
    "1. the shear opens in both tabs: det 1, a shear, A·v = (3, 2)",
    `${await kind(a)} | ${image}`,
  );
  await a.waitForTimeout(800);

  // ── 2 ───────────────────────────────────────────────────────────────────
  await dragTo(a, a.locator('[data-region="basis-grip"][data-basis="î"]'), [2, 0]);
  const dragged = await until(a, async () => same((await parsed())?.matrix, [[2, 1], [0, 1]]), 20_000);
  const followed = await until(b, async () => (await det(b)) === "2", 20_000);
  check(dragged && followed, "2. dragging î to (2, 0) writes [[2, 1], [0, 1]], and the other tab shows det 2", JSON.stringify((await parsed())?.matrix));

  // ── 3 ───────────────────────────────────────────────────────────────────
  const cell = b.locator('[data-region="matrix-entries"] input').nth(2);
  await cell.fill("1");
  await cell.press("Enter");
  await cell.blur();
  const typed = await until(b, async () => same((await parsed())?.matrix, [[2, 1], [1, 1]]), 20_000);
  const firstFollows = await until(a, async () => (await det(a)) === "1", 20_000);
  check(typed && firstFollows, "3. typing c = 1 in the other tab writes [[2, 1], [1, 1]], and the first shows det 1", JSON.stringify((await parsed())?.matrix));

  // ── 4 ───────────────────────────────────────────────────────────────────
  const notesA = a.locator('[data-region="matrix-notes"]');
  const notesB = b.locator('[data-region="matrix-notes"]');
  await notesA.click();
  await notesB.click();
  await Promise.all([
    notesA.pressSequentially("The x-axis doubled.", { delay: 45 }),
    notesB.pressSequentially(" Det went to 2.", { delay: 50 }),
  ]);
  const both = await until(
    a,
    async () => {
      const notes = (await parsed())?.notes ?? "";
      return notes.includes("The x-axis doubled.") && notes.includes("Det went to 2.");
    },
    20_000,
  );
  check(both, "4. both tabs typing in the notes at once: both sentences kept", JSON.stringify((await parsed())?.notes));

  // ── 5 ───────────────────────────────────────────────────────────────────
  await a.locator('[data-region="add-vector"]').click();
  const added = await until(b, async () => (await b.locator('[data-region="vector-row"]').count()) === 2, 20_000);
  const drawn = await b.locator('[data-region="vector"]').count();
  check(added && drawn === 2, "5. a vector added in one tab is listed and drawn in the other", `rows and arrows: ${drawn}`);

  // ── 6 ───────────────────────────────────────────────────────────────────
  const told = await a.evaluate((name) => window.__documents.find(name)?.describe(), NAME);
  check(
    told?.includes("A = [[2, 1], [1, 1]]") && told.includes("det 1") && told.includes("vector v: (1, 2) goes to (4, 3)"),
    "6. what the tutor is told matches the panel",
    told,
  );
  check(errors.length === 0, "no page errors", errors.join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
