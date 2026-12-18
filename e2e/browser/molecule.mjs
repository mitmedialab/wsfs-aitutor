/**
 * A molecule is its file's JSON text, in two tabs.
 *
 * A `.molecule` file opens as a molecular model kit, and the kit is the
 * file's shared text in its ordinary room. End to end, in the app:
 *
 *   1. a new, empty file is written as water, stored, and named as water
 *   2. building ethanol out of it by mouse: bonds drawn out of atoms, the
 *      oxygen flagged when it has one bond too many, a hydrogen erased,
 *      hydrogens filled in -- C2H6O, "this is ethanol", in both tabs
 *   3. both tabs at once: typing in the name and the notes, dragging an
 *      atom and cycling a bond -- all kept
 *   4. one tab removes an atom while the other bonds to it, at once: the atom
 *      is gone, and once it is quiet no bond in the stored file points at it
 *   5. the molecule's text, in Monaco: typing S over an O makes it sulfur in
 *      the other tab, and Ctrl+Z takes back that and only that, even after
 *      the other tab has typed above it
 *   6. both tabs show what the server holds, it is a molecule, and nothing
 *      brought back the bond that was tidied away
 *   7. the file's history: restoring an earlier version brings it back
 *
 *   node e2e/browser/molecule.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("molecule");
const [a, b] = pages;
const NAME = `ethanol-${stamp}.molecule`;

const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
const formulaIn = (page) => page.locator('[data-region="formula"]:visible').getAttribute("data-formula").catch(() => undefined);
const namedIn = (page) => page.locator('[data-region="recognized"]:visible').innerText().catch(() => "");
const atomsIn = (page) =>
  page.evaluate(() => [...document.querySelectorAll('[data-region="atom"]')].map((one) => `${one.getAttribute("data-id")}:${one.getAttribute("data-element")}`));
const bondsIn = (page) =>
  page.evaluate(() => [...document.querySelectorAll('[data-region="bond"]')].map((one) => `${one.getAttribute("data-id")}:${one.getAttribute("data-order")}`));
/** Where a point of the molecule's canvas is on the screen. */
const screenAt = (page, x, y) =>
  page.evaluate(
    ({ x, y }) => {
      const svg = document.querySelector('[data-region="molecule-canvas"]');
      const at = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM());
      return { x: at.x, y: at.y };
    },
    { x, y },
  );
const atomCenter = async (page, id) => {
  const box = await page.locator(`[data-region="atom"][data-id="${id}"] .ball`).boundingBox();
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
/** A press-drag-release, in small steps, as a hand makes it. */
const drag = async (page, from, to) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 4 });
  await page.mouse.up();
};
const palette = (page, symbol) => page.locator(`[data-region="palette-element"][data-element="${symbol}"]`).click();
const tool = (page, name) => page.locator(`[data-region="tool-${name}"]`).click();
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
/** The molecule's text as a tab's own document holds it. */
const textIn = (page) => page.evaluate(() => window.__documents.current?.text());
/**
 * Quiet: the server holds what both tabs do. Until then a check of the stored
 * file reads a moment that is already over -- a store still on its way, or a
 * tidy still waiting for the text to be left alone (2 to 4 s after the last
 * change, `lib/editors/molecule/tidy.ts`).
 */
const quiet = async () => {
  const file = await stored(NAME);
  return file !== undefined && file === (await textIn(a)) && file === (await textIn(b));
};
/** Bonds in a stored molecule that point at an atom it does not have, or double another. */
const untidy = (file) => {
  const ids = new Set((file?.atoms ?? []).map((one) => one.id));
  const pairs = new Set();
  return (file?.bonds ?? []).filter((bond) => {
    const pair = [bond.a, bond.b].sort().join("-");
    const bad = !ids.has(bond.a) || !ids.has(bond.b) || pairs.has(pair);
    pairs.add(pair);
    return bad;
  });
};

try {
  check((await create(NAME)) === 200, "an empty .molecule file was created");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nopening a new, empty molecule");
  await open(a, NAME);
  check(await until(a, async () => (await formulaIn(a)) === "H2O", 30_000), "it opens as water: H2O");
  check(/water/.test(await namedIn(a)), "named as water", await namedIn(a));
  check(await until(a, async () => (await parsed())?.atoms?.length === 3, 20_000), "and the empty file is now that molecule on the server");
  const lonePairs = await a.locator('[data-region="molecule-canvas"] .electron').count();
  check(lonePairs === 4, "the Lewis view draws the oxygen's two lone pairs", `${lonePairs} dots`);
  await a.locator('[data-region="molecule-name"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("Ethanol", { delay: 20 });

  await open(b, NAME);
  check(await until(b, async () => (await formulaIn(b)) === "H2O", 30_000), "a second tab shows it");
  check(await until(b, async () => (await b.locator('[data-region="molecule-name"]').inputValue()) === "Ethanol"), "with the name typed in the first");

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nbuilding ethanol by mouse");
  await palette(a, "C");
  await drag(a, await atomCenter(a, "o1"), await screenAt(a, 430, 140));
  check(await until(a, async () => (await atomsIn(a)).length === 4), "dragging out of the oxygen into space makes a carbon bonded to it");
  check(
    await until(a, async () => (await a.locator('[data-region="valence-problem"][data-atom="o1"]').count()) === 1),
    "the oxygen, now with three bonds, is flagged",
    await a.locator('[data-region="valence-problems"]').innerText().catch(() => ""),
  );
  check(
    await until(b, async () => (await b.locator('[data-region="atom"][data-id="o1"][data-problem="too-many"]').count()) === 1),
    "in the other tab too",
  );
  const carbon = (await atomsIn(a)).find((one) => one.endsWith(":C")).split(":")[0];
  await drag(a, await atomCenter(a, carbon), await screenAt(a, 500, 200));
  check(await until(a, async () => (await atomsIn(a)).filter((one) => one.endsWith(":C")).length === 2), "and out of the carbon, a second carbon");
  await tool(a, "erase");
  await a.locator('[data-region="atom"][data-id="h2"] .ball').click();
  check(await until(a, async () => !(await atomsIn(a)).includes("h2:H")), "erasing a hydrogen");
  check(await until(a, async () => (await a.locator('[data-region="valence-problem"][data-atom="o1"]').count()) === 0), "puts the oxygen right");
  await tool(a, "build");
  await a.locator('[data-region="fill-hydrogens"]').click();
  check(await until(a, async () => (await formulaIn(a)) === "C2H6O"), "filling in hydrogens makes C2H6O", await formulaIn(a));
  check(await until(a, async () => /ethanol/.test(await namedIn(a))), "which is ethanol", await namedIn(a));
  check(await until(b, async () => (await formulaIn(b)) === "C2H6O" && /ethanol/.test(await namedIn(b))), "and the other tab says so too");
  check(await until(a, async () => (await parsed())?.atoms?.length === 9 && (await parsed())?.bonds?.length === 8), "the stored file: nine atoms, eight bonds");

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs at once");
  await Promise.all([
    (async () => {
      await a.locator('[data-region="molecule-name"]').click();
      await a.keyboard.press("End");
      await a.keyboard.type(" (drinking alcohol)", { delay: 40 });
    })(),
    (async () => {
      await b.locator('[data-region="molecule-notes"]').click();
      await b.keyboard.type("The OH makes it an alcohol.", { delay: 40 });
    })(),
  ]);
  check(
    await until(a, async () => {
      const file = await parsed();
      return file?.name === "Ethanol (drinking alcohol)" && file?.notes === "The OH makes it an alcohol.";
    }, 30_000),
    "typing in the name and the notes at once: both kept",
    // The tabs as well as the store: a store behind the room is late, a tab without the text is a loss.
    JSON.stringify({
      name: (await parsed())?.name,
      notes: (await parsed())?.notes,
      tabs: [await a.locator('[data-region="molecule-notes"]').inputValue(), await b.locator('[data-region="molecule-notes"]').inputValue()],
    }),
  );
  await tool(a, "move");
  const before = (await parsed()).atoms.find((one) => one.id === carbon);
  const bond = (await bondsIn(b)).find((one) => one.startsWith(`${carbon}b:`))?.split(":")[0];
  const bondBox = await b.locator(`[data-region="bond"][data-id="${bond}"] .hit`).boundingBox();
  await Promise.all([
    drag(a, await atomCenter(a, carbon), await screenAt(a, before.x - 10, before.y - 60)),
    b.mouse.click(bondBox.x + bondBox.width / 2, bondBox.y + bondBox.height / 2),
  ]);
  check(
    await until(a, async () => {
      const file = await parsed();
      const moved = file?.atoms?.find((one) => one.id === carbon);
      return moved && Math.abs(moved.y - (before.y - 60)) < 6 && file.bonds.find((one) => one.id === bond)?.order === 2;
    }),
    "dragging an atom while the other tab doubles its bond: both kept",
  );
  // The bond has moved with the atom: clicked where it is now.
  const cycle = async () => {
    const box = await b.locator(`[data-region="bond"][data-id="${bond}"] .hit`).boundingBox();
    await b.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await b.waitForTimeout(250);
  };
  await cycle();
  check(await until(a, async () => (await parsed())?.bonds?.find((one) => one.id === bond)?.order === 3), "clicking it again makes it triple");
  await cycle();
  check(await until(a, async () => (await parsed())?.bonds?.find((one) => one.id === bond)?.order === 1), "and once more, single again");
  await tool(a, "build");

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\none tab removes an atom while the other bonds to it");
  // A lone nitrogen to fight over, and one to bond from.
  await palette(a, "N");
  await a.mouse.click(...Object.values(await screenAt(a, 140, 360)));
  await palette(a, "Cl");
  await a.mouse.click(...Object.values(await screenAt(a, 240, 360)));
  check(await until(b, async () => (await atomsIn(b)).filter((one) => /:(N|Cl)$/.test(one)).length === 2), "two new atoms, in both tabs");
  const ids = await atomsIn(b);
  const nitrogen = ids.find((one) => one.endsWith(":N")).split(":")[0];
  const chlorine = ids.find((one) => one.endsWith(":Cl")).split(":")[0];
  await tool(a, "erase");
  // By mouse, at once...
  const [from, to, target] = [await atomCenter(b, chlorine), await atomCenter(b, nitrogen), a.locator(`[data-region="atom"][data-id="${nitrogen}"] .ball`)];
  await Promise.all([target.click(), drag(b, from, to)]);
  // ...and, to be sure they truly overlap, by the document's own handles in the same instant: one removes, one bonds.
  await tool(a, "build");
  await palette(a, "N");
  await a.mouse.click(...Object.values(await screenAt(a, 340, 380)));
  await until(b, async () => (await atomsIn(b)).filter((one) => one.endsWith(":N")).length === 1);
  const second = (await atomsIn(b)).find((one) => one.endsWith(":N")).split(":")[0];
  await Promise.all([
    a.evaluate((id) => {
      const handle = window.__documents.current;
      const file = JSON.parse(handle.text());
      const at = file.atoms.findIndex((one) => one.id === id);
      const bonds = file.bonds.map((one, n) => [one, n]).filter(([one]) => one.a === id || one.b === id).map(([, n]) => n).sort((x, y) => y - x);
      return handle.edit([...bonds.map((n) => ({ op: "remove", path: `bonds[${n}]` })), { op: "remove", path: `atoms[${at}]` }]);
    }, second),
    b.evaluate(
      ({ id, other }) =>
        window.__documents.current.edit([{ op: "insert", path: "bonds", value: { id: "race1", a: other, b: id, order: 1, by: "tutor" } }]),
      { id: second, other: chlorine },
    ),
  ]);
  check(
    await until(a, async () => {
      const [x, y] = [await atomsIn(a), await atomsIn(b)];
      return same(x, y) && !x.some((one) => one.startsWith(`${nitrogen}:`) || one.startsWith(`${second}:`));
    }, 20_000),
    "both nitrogens are gone, in both tabs",
  );
  check(
    await until(a, async () => {
      if (!(await quiet())) return false;
      const file = await parsed();
      return file !== undefined && untidy(file).length === 0 && !file.bonds.some((one) => one.id === "race1");
    }, 25_000),
    "and once it is quiet, no bond in the stored file points at an atom that is not there",
    JSON.stringify({ untidy: untidy(await parsed()), quiet: await quiet() }),
  );
  check(!(await bondsIn(a)).some((one) => one.startsWith("race1:")), "nor is one drawn");
  // From here on, nothing may bring the tidied bond back: watched in both tabs until the end.
  for (const page of [a, b])
    await page.evaluate(() => {
      window.__race1Back = false;
      setInterval(() => (window.__race1Back ||= window.__documents.current?.text().includes('"race1"') ?? false), 20);
    });

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nthe molecule's text, in Monaco");
  await b.locator('[data-region="board-text-toggle"]').click();
  const lines = b.locator('[data-region="document-text"] .view-lines').first();
  check(await until(b, async () => (await lines.innerText()).replace(/ /g, " ").includes('"atoms": ['), 30_000), "the text is shown beside the kit");
  const inMonaco = () => b.evaluate(() => document.activeElement?.closest("[data-region=document-text]") !== null);
  for (let tries = 0; tries < 5 && !(await inMonaco()); tries++) {
    await lines.click({ position: { x: 40, y: 30 } });
    await b.waitForTimeout(300);
  }
  check(await inMonaco(), "and takes the keyboard");
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("Control+f");
  await b.keyboard.insertText('"element": "O"');
  await b.keyboard.press("Enter");
  await b.keyboard.press("Escape");
  // The find leaves the match selected: put the caret after it, then select the O and type over it.
  await b.keyboard.press("ArrowRight");
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.press("Shift+ArrowLeft");
  await b.keyboard.type("S");
  check(await until(a, async () => (await a.locator('[data-region="atom"][data-id="o1"]').getAttribute("data-element")) === "S"), "typing S over the O in the text makes it sulfur in the other tab");
  // What else is in the molecule depends on how the race above fell; the oxygen is what changed.
  check(await until(a, async () => /S/.test(await formulaIn(a)) && !/O/.test(await formulaIn(a))), "and the formula follows", await formulaIn(a));
  // The other tab types above it before it is undone: an undo that went by where the S used to be would land in the notes' place.
  await a.locator('[data-region="molecule-notes"]').click();
  await a.keyboard.press("End");
  await a.keyboard.type(" Sulfur next?", { delay: 20 });
  check(await until(b, async () => (await textIn(b))?.includes("Sulfur next?")), "the other tab's typing above it arrives");
  await b.keyboard.press("Control+z");
  check(await until(a, async () => /O/.test(await formulaIn(a)) && !/S/.test(await formulaIn(a))), "undone in the text, oxygen again", await formulaIn(a));
  check(
    await until(a, async () => {
      const [x, y] = [await textIn(a), await textIn(b)];
      try {
        return x === y && JSON.parse(x).notes === "The OH makes it an alcohol. Sulfur next?";
      } catch {
        return false;
      }
    }),
    "and nothing else: the notes typed above it are as typed, and the text is still JSON",
    (await textIn(b))?.slice(0, 120),
  );
  await b.keyboard.press("Control+y");
  check(await until(a, async () => /S/.test(await formulaIn(a)) && !/O/.test(await formulaIn(a))), "redone, sulfur again", await formulaIn(a));
  await b.keyboard.press("Control+z");
  check(await until(a, async () => /O/.test(await formulaIn(a)) && !/S/.test(await formulaIn(a))), "and undone again", await formulaIn(a));
  await b.locator('[data-region="board-text-toggle"]').click();

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file");
  check(await until(a, quiet, 20_000), "the stored file catches up with both tabs", JSON.stringify((await stored(NAME))?.slice(0, 80)));
  const final = await parsed();
  check(
    !(await a.evaluate(() => window.__race1Back)) && !(await b.evaluate(() => window.__race1Back)),
    "nothing brought the tidied bond back, in either tab: no undo, no write",
  );
  check(
    final !== undefined && new Set(final.atoms.map((one) => one.id)).size === final.atoms.length && untidy(final).length === 0,
    "the stored file is one molecule: unique ids, every bond between two of its atoms",
    final === undefined ? "does not parse" : `untidy: ${JSON.stringify(untidy(final))}; ids: ${final.atoms.map((one) => one.id).join(",")}`,
  );
  check(
    await until(a, async () => {
      const file = await parsed();
      const want = file.atoms.map((one) => `${one.id}:${one.element}`);
      return same(await atomsIn(a), want) && same(await atomsIn(b), want);
    }),
    "and both tabs show exactly what the server holds",
  );

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file's history");
  const firstTake = final.atoms.map((one) => one.id);
  await a.locator('[data-region="molecule-name"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("Second take", { delay: 20 });
  await tool(a, "erase");
  await a.locator(`[data-region="atom"][data-id="${chlorine}"] .ball`).click();
  await tool(a, "build");
  check(await until(a, async () => (await parsed())?.name === "Second take" && !(await parsed())?.atoms?.some((one) => one.id === chlorine)), "a later take is stored");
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
    if (value?.name?.startsWith("Ethanol") && same(value.atoms.map((one) => one.id), firstTake)) {
      console.log("  restoring:", JSON.stringify(value.atoms.map((one) => one.id)), JSON.stringify(value.bonds.map((one) => `${one.a}-${one.b}`)));
      await version.locator('[data-region="restore"]').click();
      restored = true;
    } else await version.locator('[data-region="preview-toggle"]').click();
  }
  check(restored, "the version before the later take is there to restore");
  check(
    await until(
      a,
      async () =>
        (await a.locator('[data-region="molecule-name"]').inputValue()).startsWith("Ethanol") &&
        (await b.locator('[data-region="molecule-name"]').inputValue()).startsWith("Ethanol") &&
        (await atomsIn(a)).some((one) => one.startsWith(`${chlorine}:`)) &&
        (await atomsIn(b)).some((one) => one.startsWith(`${chlorine}:`)),
      20_000,
    ),
    "restored, both tabs show that molecule again",
    JSON.stringify({ a: await a.locator('[data-region="molecule-name"]').inputValue(), b: await b.locator('[data-region="molecule-name"]').inputValue(), atomsA: await atomsIn(a), chlorine }),
  );
  check(await until(a, async () => (await parsed())?.name?.startsWith("Ethanol")), "and the server holds it");
  if (process.env.DEBUG || !(await atomsIn(a)).some((one) => one.startsWith(`${chlorine}:`))) {
    console.log("  stored after the restore:", await stored(NAME));
    for (const [label, page] of [["a", a], ["b", b]])
      console.log(`  tab ${label} text after the restore:`, await page.evaluate(() => window.__documents.current?.text()));
  }
  await a.screenshot({ path: `${process.env.SHOTS ?? "/tmp"}/molecule-${stamp}.png` });

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
