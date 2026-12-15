/**
 * A circuit is its file's JSON text, in two tabs.
 *
 * A `.circuit` file opens as a breadboard, solved as it is built, and the
 * breadboard is the file's shared text in its ordinary room. End to end, in
 * the app, by mouse:
 *
 *   1. a new, empty file is written as the starter circuit -- a battery and a
 *      lit bulb -- and stored, every point on one line
 *   2. built by mouse: an end dragged and a bulb placed make two bulbs in
 *      series, each half as bright; the inspector reads 0.45 A, and V = I x R
 *   3. a second tab shows it; a parallel branch placed there lights both
 *      bulbs fully in the first
 *   4. both tabs typing in one part's label at once keep both; both tabs
 *      placing a part at once keep both
 *   5. a wire across the battery is a short circuit, said in both tabs;
 *      deleted, it is gone from both
 *   6. a switch opened in one tab puts the bulbs out in the other
 *   7. the circuit's text, in Monaco: the battery's volts typed there change
 *      the current in the other tab
 *   8. both tabs show what the server holds, and it is a valid circuit
 *   9. the file's history lists its versions, and restoring an earlier one
 *      brings that circuit back in both tabs
 *
 *   node e2e/browser/circuit.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("circuit");
const [a, b] = pages;
const NAME = `bulbs-${stamp}.circuit`;

const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
/** What a tab's breadboard shows: every part, its current and glow. */
const partsOf = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-region="part"]')].map((part) => ({
      id: part.getAttribute("data-id"),
      kind: part.getAttribute("data-kind"),
      amps: Number(part.getAttribute("data-amps")),
      lit: Number(part.getAttribute("data-lit")),
    })),
  );
const kinds = async (page) => (await partsOf(page)).map((one) => one.kind).join(",");
const of = async (page, kind) => (await partsOf(page)).filter((one) => one.kind === kind);
const near = (x, y, by = 0.02) => Math.abs(x - y) <= by;
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
/** A grid point's centre on screen. */
const at = async (page, [x, y]) => {
  const dot = page.locator(`[data-region="grid-point"][data-x="${x}"][data-y="${y}"]`);
  await dot.scrollIntoViewIfNeeded();
  const box = await dot.boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
};
/** Drag from one screen place to another, as a hand would. */
const drag = async (page, [x1, y1], [x2, y2]) => {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move((x1 + x2) / 2, (y1 + y2) / 2, { steps: 4 });
  await page.mouse.move(x2, y2, { steps: 4 });
  await page.mouse.up();
};
/** Place a part of `kind` from one grid point to another. */
const place = async (page, kind, from, to) => {
  await page.locator(`[data-region="place-kind"][data-kind="${kind}"]`).click();
  await drag(page, await at(page, from), await at(page, to));
};
const partEl = (page, id) => page.locator(`[data-region="part"][data-id="${id}"]`);
const select = async (page, id) => {
  // A point on the part that nothing else covers and that is not a dot (a press on a dot starts a new part).
  const el = partEl(page, id);
  const from = (await el.getAttribute("data-from")).split(",").map(Number);
  const to = (await el.getAttribute("data-to")).split(",").map(Number);
  const [x1, y1] = await at(page, from);
  const [x2, y2] = await at(page, to);
  let spot;
  for (const t of [0.5, 0.4, 0.6, 0.3, 0.7, 0.25, 0.75]) {
    const x = x1 + (x2 - x1) * t;
    const y = y1 + (y2 - y1) * t;
    const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[data-region="part"]')?.getAttribute("data-id"), [x, y]);
    if (hit === id && Math.min(Math.hypot(x - x1, y - y1), Math.hypot(x - x2, y - y2)) > 16) {
      spot = [x, y];
      break;
    }
  }
  if (!spot) {
    const box = await el.boundingBox();
    spot = [box.x + box.width / 2, box.y + box.height / 2];
  }
  await page.mouse.click(spot[0], spot[1]);
  try {
    await page.locator(`[data-region="inspector"][data-id="${id}"]`).waitFor({ timeout: 5000 });
  } catch (error) {
    const hit = await page.evaluate(([x, y]) => {
      const e = document.elementFromPoint(x, y);
      return `${e?.tagName}.${e?.getAttribute("class")} in ${e?.closest('[data-region="part"]')?.getAttribute("data-id")}`;
    }, spot);
    console.log(`  (select ${id} from ${from} to ${to}: clicked ${spot.map(Math.round)}, hit ${hit})`);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT.replace(/\.png$/, "-fail.png") });
    throw error;
  }
};
/** The stored part between two points, by kind. */
const storedPart = async (kind, from, to) =>
  ((await parsed())?.parts ?? []).find((one) => one.kind === kind && same(one.from, from) && same(one.to, to));

try {
  check((await create(NAME)) === 200, "an empty .circuit file was created");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nopening a new, empty circuit");
  await open(a, NAME);
  check(await until(a, async () => (await kinds(a)) === "battery,wire,bulb,wire", 30_000), "it opens as the starter: a battery, wires and a bulb", await kinds(a));
  check(await until(a, async () => (await of(a, "bulb"))[0]?.lit === 1), "and the bulb is lit, fully");
  check(await until(a, async () => (await parsed())?.parts?.length === 4, 20_000), "the empty file is now that circuit on the server");
  check(
    ((await stored(NAME)) ?? "").split("\n").filter((line) => line.includes('"from"')).every((line) => /"from": \[\d+, \d+\]/.test(line)),
    "every point is one line of the file",
  );
  await a.locator('[data-region="circuit-title"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("Two bulbs", { delay: 20 });

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nbuilding by mouse: two bulbs in series");
  const bulb = (await of(a, "bulb"))[0].id;
  await select(a, bulb);
  const end = a.locator('[data-region="part-end"][data-end="to"]');
  const box = await end.boundingBox();
  await drag(a, [box.x + box.width / 2, box.y + box.height / 2], await at(a, [7, 4]));
  check(await until(a, async () => same((await parsed())?.parts?.find((one) => one.id === bulb)?.to, [7, 4])), "dragging the bulb's end moves it, in the file");
  await place(a, "bulb", [7, 4], [7, 6]);
  check(await until(a, async () => (await storedPart("bulb", [7, 4], [7, 6])) !== undefined), "a bulb placed by dragging dot to dot is in the file");
  check(
    await until(a, async () => {
      const bulbs = await of(a, "bulb");
      return bulbs.length === 2 && bulbs.every((one) => near(one.lit, 0.5) && near(one.amps, 0.45, 0.001));
    }),
    "two bulbs in series: 0.45 A through each, each half as bright",
    JSON.stringify(await of(a, "bulb")),
  );
  await select(a, bulb);
  check((await a.locator('[data-region="inspector-current"]').innerText()) === "0.45 A", "the inspector reads the current", await a.locator('[data-region="inspector-current"]').innerText());
  check(
    /V = I × R: 4.5 V = 0.45 A × 10 Ω/.test(await a.locator('[data-region="ohms-law"]').innerText()),
    "and shows Ohm's law with its numbers",
    await a.locator('[data-region="ohms-law"]').innerText(),
  );
  check((await a.locator('[data-region="current"]').count()) >= 5, "current is drawn moving through the loop", `${await a.locator('[data-region="current"]').count()}`);

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\na second tab, and a parallel branch");
  await open(b, NAME);
  check(await until(b, async () => (await of(b, "bulb")).length === 2, 30_000), "the second tab shows both bulbs");
  check(await until(b, async () => (await b.locator('[data-region="circuit-title"]').inputValue()) === "Two bulbs"), "and the title typed in the first");
  await place(b, "bulb", [10, 2], [10, 6]);
  await place(b, "wire", [7, 2], [10, 2]);
  await place(b, "wire", [10, 6], [7, 6]);
  check(
    await until(a, async () => {
      const bulbs = await of(a, "bulb");
      return bulbs.length === 3 && bulbs.filter((one) => near(one.lit, 1)).length === 1 && bulbs.filter((one) => near(one.lit, 0.5)).length === 2;
    }),
    "built in the other tab, the parallel bulb lights fully here, the series pair stays half",
    JSON.stringify(await of(a, "bulb")),
  );
  const battery = (await of(a, "battery"))[0];
  check(near(battery.amps, 1.35, 0.001), "and the battery gives the sum: 0.45 + 0.9 = 1.35 A", `${battery.amps}`);

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs at once");
  await select(a, bulb);
  await select(b, bulb);
  const labelA = a.locator('[data-region="part-label"]');
  const labelB = b.locator('[data-region="part-label"]');
  await labelA.click();
  await labelB.click();
  await Promise.all([a.keyboard.type("Left", { delay: 40 }), (async () => {
    await b.waitForTimeout(60);
    await b.keyboard.type(" bulb", { delay: 40 });
  })()]);
  const label = async () => ((await parsed())?.parts ?? []).find((one) => one.id === bulb)?.label ?? "";
  check(
    await until(a, async () => {
      const said = await label();
      return said.length === "Left bulb".length && [..."Left"].every((c) => said.includes(c)) && said.includes("bulb");
    }),
    "both typings in one label are kept, in the file",
    JSON.stringify(await label()),
  );
  check(
    await until(a, async () => (await labelA.inputValue()) === (await labelB.inputValue()) && (await labelA.inputValue()) === (await label())),
    "and the same in both tabs",
    `${await labelA.inputValue()} / ${await labelB.inputValue()}`,
  );
  await a.keyboard.press("Escape");
  await Promise.all([place(a, "resistor", [3, 0], [6, 0]), place(b, "voltmeter", [11, 2], [11, 6])]);
  check(
    await until(a, async () => (await storedPart("resistor", [3, 0], [6, 0])) !== undefined && (await storedPart("voltmeter", [11, 2], [11, 6])) !== undefined),
    "two parts placed at once, one in each tab: both kept",
  );
  check(await until(b, async () => (await kinds(b)) === (await kinds(a))), "and both tabs show both", `${await kinds(a)} / ${await kinds(b)}`);

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\na short circuit");
  await place(b, "wire", [2, 2], [2, 6]);
  check(
    await until(a, async () => (await a.locator('[data-region="circuit-issues"] [data-kind="short"]').count()) === 1),
    "a wire across the battery: the other tab says it is a short circuit",
  );
  check(await until(a, async () => (await of(a, "bulb")).every((one) => one.lit === 0)), "and every bulb is out");
  await until(a, async () => (await storedPart("wire", [2, 2], [2, 6])) !== undefined);
  const across = (await storedPart("wire", [2, 2], [2, 6]))?.id;
  await select(a, across);
  await a.keyboard.press("Delete");
  check(await until(b, async () => (await partEl(b, across).count()) === 0 && (await b.locator('[data-region="circuit-issues"] [data-kind="short"]').count()) === 0), "deleted in one tab, it is gone in the other");
  check(await until(a, async () => (await of(a, "bulb")).some((one) => one.lit > 0)), "and the bulbs light again");

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\na switch");
  const bottom = (await storedPart("wire", [7, 6], [2, 6]))?.id;
  await select(b, bottom);
  await b.keyboard.press("Delete");
  await place(b, "switch", [7, 6], [2, 6]);
  await until(b, async () => (await of(b, "switch")).length === 1);
  const sw = (await of(b, "switch"))[0]?.id;
  check(await until(a, async () => (await of(a, "bulb")).some((one) => one.lit > 0) && (await partEl(a, sw).count()) === 1), "a closed switch in place of a wire: the bulbs stay lit");
  await select(b, sw);
  await b.locator('[data-region="switch-flip"]').click();
  check(await until(a, async () => (await of(a, "bulb")).every((one) => one.lit === 0)), "opened in one tab, every bulb goes out in the other");
  check(await until(a, async () => (await a.locator('[data-region="circuit-issues"] [data-kind="open"]').count()) === 1), "and it says why: no complete loop");
  await b.locator('[data-region="switch-flip"]').click();
  check(await until(a, async () => (await of(a, "bulb")).some((one) => one.lit > 0)), "closed again, they light");

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nthe circuit's text, in Monaco");
  await b.keyboard.press("Escape");
  await b.locator('[data-region="board-text-toggle"]').click();
  const lines = b.locator('[data-region="document-text"] .view-lines').first();
  check(await until(b, async () => (await lines.innerText()).replace(/ /g, " ").includes('"parts": ['), 30_000), "the text is shown beside the breadboard");
  const inMonaco = () => b.evaluate(() => document.activeElement?.closest("[data-region=document-text]") !== null);
  for (let tries = 0; tries < 5 && !(await inMonaco()); tries++) {
    await lines.click({ position: { x: 40, y: 30 } });
    await b.waitForTimeout(300);
  }
  check(await inMonaco(), "and takes the keyboard");
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("Control+f");
  await b.keyboard.insertText('"value": 9,');
  await b.keyboard.press("Enter");
  await b.keyboard.press("Escape");
  await b.keyboard.press("Home");
  for (let n = 0; n < '"value": '.length; n++) await b.keyboard.press("ArrowRight");
  await b.keyboard.press("Shift+ArrowRight");
  await b.keyboard.type("3");
  check(await until(a, async () => near((await of(a, "battery"))[0]?.amps ?? 0, 0.45, 0.001)), "typing 3 V for the battery in the text: a third of the current in the other tab", JSON.stringify(await of(a, "battery")));
  check(await until(a, async () => ((await parsed())?.parts ?? []).find((one) => one.kind === "battery")?.value === 3), "and in the stored file");
  await b.locator('[data-region="board-text-toggle"]').click();

  // ── 8 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file");
  await a.waitForTimeout(2500);
  const final = await parsed();
  check(final !== undefined && new Set(final.parts.map((one) => one.id)).size === final.parts.length, "the stored file is one circuit, unique ids");
  const drawn = async (page) => (await partsOf(page)).map((one) => `${one.id}:${one.kind}`).sort();
  check(await until(a, async () => same(await drawn(a), await drawn(b))), "both tabs show the same circuit");
  check(
    await until(a, async () => same(await drawn(a), ((await parsed())?.parts ?? []).map((one) => `${one.id}:${one.kind}`).sort())),
    "and exactly what the server holds",
  );

  // ── 9 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file's history");
  const before = (final?.parts ?? []).length;
  await a.locator('[data-region="circuit-title"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("Rebuilt", { delay: 20 });
  await place(a, "resistor", [0, 7], [3, 7]);
  check(
    await until(a, async () => (await parsed())?.title === "Rebuilt" && (await parsed())?.parts?.length === before + 1),
    "a later version is stored",
    `${(await parsed())?.title} with ${(await parsed())?.parts?.length} parts, ${before} before`,
  );
  await a.waitForTimeout(1500);
  await a.locator('[data-region="history-offer"]:visible').first().click();
  const versions = a.locator('[data-region="version"]');
  check(await until(a, async () => (await versions.count()) >= 2, 20_000), "the history lists the file's versions", `${await versions.count()}`);
  let restored = false;
  const total = await versions.count();
  for (let n = 0; n < total && !restored; n++) {
    const version = versions.nth(n);
    await version.locator('[data-region="preview-toggle"]').click();
    const preview = version.locator('[data-region="preview"] pre');
    await until(a, async () => !(await preview.innerText().catch(() => "")).startsWith("Reading"), 10_000);
    let value;
    try {
      value = JSON.parse(await preview.innerText().catch(() => ""));
    } catch {
      value = undefined;
    }
    if (value?.title === "Two bulbs" && value.parts?.length === before) {
      await version.locator('[data-region="restore"]').click();
      restored = true;
    } else await version.locator('[data-region="preview-toggle"]').click();
  }
  check(restored, "the version before it is there to restore");
  check(
    await until(
      a,
      async () =>
        (await a.locator('[data-region="circuit-title"]').inputValue()) === "Two bulbs" &&
        (await b.locator('[data-region="circuit-title"]').inputValue()) === "Two bulbs" &&
        (await partsOf(a)).length === before &&
        (await partsOf(b)).length === before,
      20_000,
    ),
    "restored, both tabs show that circuit again",
  );
  check(await until(a, async () => (await parsed())?.title === "Two bulbs"), "and the server holds it");
  await a.screenshot({ path: process.env.SHOT ?? `/tmp/circuit-${stamp}.png` });

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
