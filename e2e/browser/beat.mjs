/**
 * A beat is its file's JSON text, in two tabs.
 *
 * A `.beat` file opens as a step sequencer's grid, and the grid is the
 * file's shared text in its ordinary room. End to end, in the app:
 *
 *   1. a new, empty file is written as the starter beat, and stored
 *   2. a step toggled in one tab shows in the other, and in the stored file
 *      as one changed element
 *   3. both tabs toggling different steps at once keep both
 *   4. both tabs typing in one track's name at once keep both typings
 *   5. the tempo slider, adding, moving and deleting a track, across tabs
 *   6. the beat's text, in Monaco, changes the grid in the other tab
 *   7. playing moves the playhead; stopping stops it
 *   8. both tabs show what the server holds, and it is a valid beat
 *   9. the file's history lists its versions, and restoring an earlier one
 *      brings that beat back in both tabs
 *
 *   node e2e/browser/beat.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("beat");
const [a, b] = pages;
const NAME = `groove-${stamp}.beat`;

const track = (page, n) => page.locator(`[data-region="track"][data-track="${n}"]`);
const step = (page, t, s) => page.locator(`[data-region="step"][data-track="${t}"][data-step="${s}"]:not([data-degree])`);
const note = (page, t, s, d) => page.locator(`[data-region="step"][data-track="${t}"][data-step="${s}"][data-degree="${d}"]`);
const isOn = (locator) => locator.getAttribute("data-on").then((on) => on === "true").catch(() => false);
const tracksIn = (page) => page.locator('[data-region="track"]').count();
const nameOf = (page, n) => track(page, n).locator('[data-region="track-name"]').inputValue().catch(() => undefined);
const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
/** What a tab's grid shows: every track's name and steps, as the file says them. */
const gridOf = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('[data-region="track"]')].map((track) => {
      const steps = [];
      for (const cell of track.querySelectorAll('[data-region="step"]')) {
        const n = Number(cell.getAttribute("data-step"));
        const degree = cell.getAttribute("data-degree");
        const on = cell.getAttribute("data-on") === "true";
        if (degree === null) steps[n] = on ? 1 : 0;
        else {
          steps[n] ??= null;
          if (on) steps[n] = Number(degree);
        }
      }
      return { name: track.querySelector('[data-region="track-name"]').value, steps };
    }),
  );
/** The same, from the stored file. */
const gridIn = (file) =>
  (file?.tracks ?? []).map((one) => ({
    name: one.name,
    steps: one.steps.map((value) => (["kick", "snare", "hat", "clap"].includes(one.sound) ? (value ? 1 : 0) : value)),
  }));
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const typeInto = async (page, locator, typed, { home = false } = {}) => {
  await locator.click();
  await page.keyboard.press(home ? "Home" : "End");
  await page.keyboard.type(typed, { delay: 30 });
};

try {
  check((await create(NAME)) === 200, "an empty .beat file was created");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nopening a new, empty beat");
  await open(a, NAME);
  check(await until(a, async () => (await tracksIn(a)) === 6, 30_000), "it opens as the starter beat: six tracks");
  check(
    await until(a, async () => (await parsed())?.tracks?.length === 6, 20_000),
    "and the empty file is now that beat on the server",
    (await parsed())?.tracks?.map((one) => one.sound).join(", "),
  );
  check(
    ((await stored(NAME)) ?? "").split("\n").filter((line) => line.includes('"steps"')).every((line) => /"steps": \[.*\],?$/.test(line)),
    "each track's steps are one line of the file",
  );
  await a.locator('[data-region="beat-title"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("First take", { delay: 20 });

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\na second tab, and a step");
  await open(b, NAME);
  check(await until(b, async () => (await tracksIn(b)) === 6, 30_000), "the second tab shows it");
  check(await until(b, async () => (await b.locator('[data-region="beat-title"]').inputValue()) === "First take"), "with the title typed in the first");
  await until(a, async () => (await parsed())?.title === "First take");
  const was = (await stored(NAME)) ?? "";
  await step(a, 0, 1).click();
  check(await until(b, () => isOn(step(b, 0, 1))), "a step toggled in one tab is on in the other");
  check(await until(a, async () => (await parsed())?.tracks?.[0]?.steps?.[1] === 1), "and in the stored file");
  const now = (await stored(NAME)) ?? "";
  const changed = now.split("\n").filter((line, n) => line !== was.split("\n")[n]);
  check(
    changed.length === 1 && changed[0].includes('"steps": [1, 1,') && now.length === was.length,
    "as one changed element: one line, the same length",
    JSON.stringify(changed),
  );

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs toggling different steps at once");
  await Promise.all([step(a, 0, 2).click(), step(b, 1, 3).click()]);
  check(
    await until(a, async () => (await isOn(step(a, 0, 2))) && (await isOn(step(a, 1, 3))) && (await isOn(step(b, 0, 2))) && (await isOn(step(b, 1, 3)))),
    "both steps are on, in both tabs",
  );
  await Promise.all([note(a, 4, 2, 4).click(), note(b, 4, 2, 6).click()]);
  check(
    await until(a, async () => {
      const [x, y] = [await gridOf(a), await gridOf(b)];
      return same(x, y) && [4, 6].includes(x[4].steps[2]);
    }),
    "one note set to two at once is one of them, the same in both",
    JSON.stringify((await gridOf(a))[4]?.steps),
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs typing in one track's name at once");
  await Promise.all([
    typeInto(a, track(a, 0).locator('[data-region="track-name"]'), " one"),
    typeInto(b, track(b, 0).locator('[data-region="track-name"]'), "Big ", { home: true }),
  ]);
  check(
    await until(a, async () => (await nameOf(a, 0)) === "Big Kick one" && (await nameOf(b, 0)) === "Big Kick one"),
    "both typings are kept, in both tabs",
    `${await nameOf(a, 0)} / ${await nameOf(b, 0)}`,
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\ntempo, and adding, moving and deleting a track");
  await a.locator('[data-region="tempo"]').fill("140");
  check(await until(b, async () => (await b.locator('[data-region="tempo-number"]').inputValue()) === "140"), "the tempo slider moves the other tab's tempo");
  check(await until(a, async () => (await parsed())?.tempo === 140), "and the stored one");
  await a.locator('[data-region="add-track-sound"]').selectOption("pluck");
  await a.locator('[data-region="add-track"]').click();
  check(await until(b, async () => (await tracksIn(b)) === 7 && (await track(b, 6).getAttribute("data-sound")) === "pluck"), "a track added in one tab is in the other");
  await track(b, 6).locator('[data-region="track-up"]').click();
  check(
    await until(a, async () => (await track(a, 5).getAttribute("data-sound")) === "pluck" && (await track(a, 6).getAttribute("data-sound")) === "lead"),
    "moved up in the other, it moves here",
  );
  await track(a, 5).locator('[data-region="track-delete"]').click();
  check(
    await until(b, async () => (await tracksIn(b)) === 6 && (await tracksIn(a)) === 6 && (await track(b, 5).getAttribute("data-sound")) === "lead"),
    "and deleted here, it is gone there",
  );

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nthe beat's text, in Monaco");
  await b.locator('[data-region="board-text-toggle"]').click();
  const lines = b.locator('[data-region="document-text"] .view-lines').first();
  check(await until(b, async () => (await lines.innerText()).replace(/\u00a0/g, " ").includes('"tracks": ['), 30_000), "the text is shown beside the grid");
  const inMonaco = () => b.evaluate(() => document.activeElement?.closest("[data-region=document-text]") !== null);
  for (let tries = 0; tries < 5 && !(await inMonaco()); tries++) {
    await lines.click({ position: { x: 40, y: 30 } });
    await b.waitForTimeout(300);
  }
  check(await inMonaco(), "and takes the keyboard");
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("Control+f");
  await b.keyboard.insertText('"name": "Clap"');
  await b.keyboard.press("Enter");
  await b.keyboard.press("Escape");
  for (let n = 0; n < 4; n++) await b.keyboard.press("ArrowDown");
  await b.keyboard.press("Home");
  for (let n = 0; n < '"steps": ['.length; n++) await b.keyboard.press("ArrowRight");
  await b.keyboard.press("Shift+ArrowRight");
  // A keystroke, not `insertText`: text that arrives with no key event is not stored until the next one.
  await b.keyboard.type("1");
  check(await until(a, () => isOn(step(a, 3, 0))), "typing a step's 1 in the text turns the step on in the other tab");
  check(
    await until(a, async () => (await parsed())?.tracks?.[3]?.steps?.[0] === 1),
    "and in the stored file",
    JSON.stringify((await parsed())?.tracks?.map((one) => `${one.name}: ${JSON.stringify(one.steps)}`)),
  );
  await b.locator('[data-region="board-text-toggle"]').click();

  // ── 6½ ──────────────────────────────────────────────────────────────────
  console.log("\ntyping a track's name while the other tab moves that track");
  const nameIn = (page, n) => track(page, n).locator('[data-region="track-name"]');
  const movedId = await track(a, 2).getAttribute("data-id");
  await nameIn(a, 2).click();
  await a.keyboard.press("End");
  await a.keyboard.type(" one", { delay: 40 });
  // Each has to have arrived, however slow the service: what is typed into the track's old place goes with it, by design.
  await until(b, async () => (await nameIn(b, 2).inputValue()).endsWith(" one"));
  await track(b, 2).locator('[data-region="track-up"]').click();
  await until(a, async () => (await track(a, 1).getAttribute("data-id")) === movedId);
  await a.keyboard.type(" two", { delay: 40 });
  const movedName = async () => ((await parsed())?.tracks ?? []).find((one) => one.id === movedId)?.name ?? "";
  check(
    await until(a, async () => (await movedName()).endsWith(" two")),
    "the keys typed after the move still land in that track's name",
    JSON.stringify(await movedName()),
  );
  check(
    await until(a, async () => ((await parsed())?.tracks ?? []).findIndex((one) => one.id === movedId) === 1),
    "and the track did move",
  );

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nplaying");
  await a.locator('[data-region="play"]').click();
  const head = a.locator('[data-region="playhead"]');
  const seen = new Set();
  await until(a, async () => {
    const at = await head.getAttribute("data-step", { timeout: 500 }).catch(() => null);
    if (at !== null) seen.add(at);
    return seen.size >= 3;
  }, 10_000);
  check(seen.size >= 3, "playing moves the playhead", [...seen].join(" "));
  await a.locator('[data-region="play"]').click();
  check(await until(a, async () => (await head.count()) === 0), "and stopping stops it");

  // ── 8 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file");
  await a.waitForTimeout(2500);
  const final = await parsed();
  check(final !== undefined && final.tracks.length === 6 && new Set(final.tracks.map((one) => one.id)).size === 6, "the stored file is one beat, six tracks, unique ids");
  check(await until(a, async () => same(await gridOf(a), await gridOf(b))), "both tabs show the same beat");
  // One more write from the tab that typed in the text, which stores what it had (see `known` above).
  await note(b, 5, 15, 0).click();
  await note(b, 5, 15, 0).click();
  check(
    await until(a, async () => {
      const server = gridIn(await parsed());
      return same(await gridOf(a), server) && same(await gridOf(b), server);
    }),
    "and exactly what the server holds",
    JSON.stringify({ a: await gridOf(a), server: gridIn(await parsed()) }),
  );

  // ── 9 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file's history");
  const firstTake = gridIn(final);
  await a.locator('[data-region="beat-title"]').click();
  await a.keyboard.press("Control+a");
  await a.keyboard.type("Second take", { delay: 20 });
  await step(a, 0, 3).click();
  check(await until(a, async () => (await parsed())?.title === "Second take" && (await parsed())?.tracks?.[0]?.steps?.[3] === 1), "a later take is stored");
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
    const said = await preview.innerText().catch(() => "");
    let value;
    try {
      value = JSON.parse(said);
    } catch {
      value = undefined;
    }
    if (value?.title === "First take" && same(gridIn(value), firstTake)) {
      await version.locator('[data-region="restore"]').click();
      restored = true;
    } else await version.locator('[data-region="preview-toggle"]').click();
  }
  check(restored, "the version before the later take is there to restore");
  check(
    await until(
      a,
      async () =>
        (await a.locator('[data-region="beat-title"]').inputValue()) === "First take" &&
        (await b.locator('[data-region="beat-title"]').inputValue()) === "First take" &&
        same(await gridOf(a), firstTake) &&
        same(await gridOf(b), firstTake),
      20_000,
    ),
    "restored, both tabs show that beat again",
    `${await a.locator('[data-region="beat-title"]').inputValue()} / ${await b.locator('[data-region="beat-title"]').inputValue()}`,
  );
  check(await until(a, async () => (await parsed())?.title === "First take"), "and the server holds it");

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
