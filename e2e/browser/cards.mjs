/**
 * A flashcard deck is its file's JSON text, in two tabs.
 *
 * A `.cards` file opens as cards, and the cards are the file's shared text
 * in its ordinary room (`lib/editors/cards/format.ts`, `lib/json/document.ts`).
 * End to end, in the app:
 *
 *   1. a new, empty deck is written as one, and stored
 *   2. typing on a card reaches the other tab
 *   3. both tabs typing on ONE card's back at once keep both their typing,
 *      slowly and as fast as keys can go
 *   4. both tabs adding a card at once keep both; deleting and moving reach
 *      the other tab
 *   5. the deck's text, in Monaco, edits the cards in the other tab
 *   6. studying: an attempt, the answer beside it, and Got it / Not yet move
 *      the card between boxes -- in the file
 *   7. both tabs and the server hold one deck
 *   8. the file's history lists its versions, each saved one with who saved
 *      it, and restoring an earlier one brings its cards back in both tabs
 *
 *   node e2e/browser/cards.mjs      # from the repo root, with the stack up
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, email, pages, errors, create, stored, open, stamp } = await session("cards");
const [a, b] = pages;
const NAME = `cells-${stamp}.cards`;

const card = (page, n) => page.locator(`[data-region="card"][data-index="${n}"]:visible`);
const field = (page, n, name) => card(page, n).locator(`[data-region="card-${name}"]`);
const valueOf = (page, n, name) => field(page, n, name).inputValue().catch(() => undefined);
const cardsIn = (page) => page.locator('[data-region="card"]:visible').count();
const shown = (page) =>
  page
    .locator('[data-region="card"]:visible')
    .evaluateAll((cards) =>
      cards.map((one) => ({
        id: one.dataset.card,
        front: one.querySelector('[data-region="card-front"]').value,
        back: one.querySelector('[data-region="card-back"]').value,
      })),
    );
const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
const inFile = (deck) => (deck?.cards ?? []).map(({ id, front, back }) => ({ id, front, back }));
const typeAt = async (page, n, name, typed, where = "end", delay = 25) => {
  await field(page, n, name).click();
  await page.keyboard.press(where === "end" ? "Control+End" : "Control+Home");
  await page.keyboard.type(typed, { delay });
};
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

try {
  check((await create(NAME)) === 200, "an empty .cards file was created");

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nopening a new, empty deck");
  await open(a, NAME);
  check(await until(a, async () => (await cardsIn(a)) === 1, 30_000), "it opens as a deck with one card");
  check(
    await until(a, async () => (await parsed())?.cards?.length === 1, 20_000),
    "and the empty file is now a deck on the server",
    JSON.stringify(Object.keys((await parsed()) ?? {})),
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\na second tab, and typing");
  await open(b, NAME);
  check(await until(b, async () => (await cardsIn(b)) === 1, 30_000), "the second tab shows it");
  await a.locator('[data-region="deck-title"]:visible').click();
  await a.keyboard.type("Cells", { delay: 20 });
  await typeAt(a, 0, "front", "What makes energy?");
  await typeAt(a, 0, "back", "Mitochondria");
  check(
    await until(b, async () => (await valueOf(b, 0, "front")) === "What makes energy?" && (await valueOf(b, 0, "back")) === "Mitochondria"),
    "what one tab types, the other shows",
  );
  check(
    await until(b, async () => (await b.locator('[data-region="deck-title"]:visible').inputValue()) === "Cells"),
    "the title too",
  );

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nboth tabs typing on one card's back at once");
  await Promise.all([typeAt(a, 0, "back", "The ", "start", 40), typeAt(b, 0, "back", ", in every cell", "end", 40)]);
  const want = "The Mitochondria, in every cell";
  check(
    await until(a, async () => (await valueOf(a, 0, "back")) === want && (await valueOf(b, 0, "back")) === want),
    "both tabs end with both people's typing, whole",
    JSON.stringify(await valueOf(a, 0, "back")),
  );
  check(await until(a, async () => (await parsed())?.cards?.[0]?.back === want, 15_000), "and so does the file");
  // Faster than anybody types, into one box from both ends: nothing lost either side.
  await Promise.all([typeAt(a, 0, "hint", "energy from food -- ", "start", 8), typeAt(b, 0, "hint", "where is it made?", "end", 8)]);
  // The hint was empty, so its start and end are one place: the two runs, whole, in either order.
  const hints = ["energy from food -- where is it made?", "where is it made?energy from food -- "];
  check(
    await until(a, async () => hints.includes(await valueOf(a, 0, "hint")) && (await valueOf(a, 0, "hint")) === (await valueOf(b, 0, "hint"))),
    "both typing fast into one hint: every character of both",
    JSON.stringify([await valueOf(a, 0, "hint"), await valueOf(b, 0, "hint")]),
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nadding, deleting and moving cards");
  const adder = (page, n) => page.locator('[data-region="add-card"]:visible').nth(n);
  await Promise.all([adder(a, 1).click(), adder(b, 0).click()]);
  check(
    await until(a, async () => (await cardsIn(a)) === 3 && (await cardsIn(b)) === 3),
    "both tabs adding a card at once: both cards, in both tabs",
    `${await cardsIn(a)} and ${await cardsIn(b)}`,
  );
  check(
    await until(a, async () => same((await shown(a)).map((one) => one.id), (await shown(b)).map((one) => one.id))),
    "in the same order",
  );
  // B's card went to the top, A's after the first: fill A's (the last), and delete B's.
  await typeAt(a, 2, "front", "Holds DNA?");
  await typeAt(a, 2, "back", "The nucleus");
  await card(b, 0).locator('[data-region="card-delete"]').click();
  check(
    await until(a, async () => (await cardsIn(a)) === 2 && (await cardsIn(b)) === 2),
    "a card deleted in one tab goes in the other",
  );
  await card(a, 1).locator('[data-region="card-up"]').click();
  check(
    await until(b, async () => (await valueOf(b, 0, "front")) === "Holds DNA?" && (await valueOf(b, 1, "front")) === "What makes energy?"),
    "a card moved in one tab moves in the other",
  );
  // Both moving one card at once: it moves once.
  // Each tab's own button of that card, pressed as it is: a click by place
  // waits, or finds another card there, once the other tab's move has come.
  const downs = await Promise.all([a, b].map((page) => card(page, 0).locator('[data-region="card-down"]').elementHandle()));
  await Promise.all(downs.map((down) => down.evaluate((button) => button.click())));
  check(
    await until(a, async () => {
      const [inA, inB] = [await shown(a), await shown(b)];
      return same(inA, inB) && inA.length === 2 && inA[1].front === "Holds DNA?";
    }),
    "both tabs moving one card at once: it moves once",
    JSON.stringify((await shown(a)).map((one) => one.front)),
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nthe deck's text, in Monaco");
  await b.locator('[data-region="board-text-toggle"]').click();
  const lines = b.locator('[data-region="document-text"] .view-lines').first();
  check(
    await until(b, async () => (await lines.innerText()).replace(/ /g, " ").includes('"cards": ['), 30_000),
    "the text is shown beside the cards",
  );
  const inMonaco = () => b.evaluate(() => document.activeElement?.closest("[data-region=document-text]") !== null);
  for (let tries = 0; tries < 5 && !(await inMonaco()); tries++) {
    await lines.click({ position: { x: 40, y: 30 } });
    await b.waitForTimeout(300);
  }
  check(await inMonaco(), "and takes the keyboard");
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("Control+f");
  await b.keyboard.insertText("The nucleus");
  await b.keyboard.press("Enter");
  await b.keyboard.press("Escape");
  await b.keyboard.press("ArrowLeft");
  await b.keyboard.insertText("Inside: ");
  check(
    await until(a, async () => (await shown(a)).some((one) => one.back === "Inside: The nucleus")),
    "typing in the text changes the card, in the other tab",
    JSON.stringify((await shown(a)).map((one) => one.back)),
  );
  if (process.env.SHOTS) await b.screenshot({ path: `${process.env.SHOTS}/cards-text.png` });
  await b.locator('[data-region="board-text-toggle"]').click();

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\nstudying");
  await a.locator('[data-region="mode-study"]:visible').click();
  const front = a.locator('[data-region="study-front"]:visible');
  check(await until(a, async () => (await front.count()) === 1), "a card's front is shown");
  const first = await a.locator('[data-region="study-card"]:visible').getAttribute("data-card");
  await a.locator('[data-region="study-attempt"]:visible').fill("something about energy");
  await a.locator('[data-region="study-flip"]:visible').click();
  check(
    await until(a, async () => (await a.locator('[data-region="study-yours"]:visible').innerText()) === "something about energy"),
    "flipped: the attempt is shown beside the answer",
  );
  check((await a.locator('[data-region="study-back"]:visible').count()) === 1, "and the answer");
  if (process.env.SHOTS) await a.screenshot({ path: `${process.env.SHOTS}/cards-study.png` });
  await a.locator('[data-region="study-got"]:visible').click();
  const cardIn = async (id) => (await parsed())?.cards?.find((one) => one.id === id);
  check(
    await until(a, async () => {
      const one = await cardIn(first);
      return one?.box === 2 && one?.seen === 1 && one?.missed === 0;
    }, 15_000),
    "Got it: the card is in box 2, seen once, in the file",
    JSON.stringify(await cardIn(first)),
  );
  const second = await a.locator('[data-region="study-card"]:visible').getAttribute("data-card");
  check(second !== null && second !== first, "and the next card comes up");
  await a.locator('[data-region="study-flip"]:visible').click();
  await a.locator('[data-region="study-missed"]:visible').click();
  check(
    await until(a, async () => {
      const one = await cardIn(second);
      return one?.box === 1 && one?.seen === 1 && one?.missed === 1;
    }, 15_000),
    "Not yet: box 1, seen once, missed once, in the file",
    JSON.stringify(await cardIn(second)),
  );
  check(
    await until(b, async () => (await b.locator(`[data-region="card"][data-card="${first}"]:visible`).getAttribute("data-box")) === "2"),
    "and the other tab sees the card move up a box",
  );
  await a.locator('[data-region="mode-edit"]:visible').click();

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file");
  await a.waitForTimeout(2500);
  const final = await parsed();
  check(final !== undefined && Array.isArray(final.cards), "the stored file is one deck", final ? "" : String(await stored(NAME)).slice(0, 200));
  check(
    same(inFile(final), await shown(a)) && same(inFile(final), await shown(b)),
    "and it says what both tabs show",
    JSON.stringify(inFile(final)),
  );

  // ── 8 ───────────────────────────────────────────────────────────────────
  console.log("\nthe file's history");
  await a.locator('[data-region="history-offer"]:visible').click();
  const versions = a.locator('[data-region="version"]');
  check(await until(a, async () => (await versions.count()) >= 3, 15_000), "it lists the file's versions", `${await versions.count()}`);
  const savers = await a.locator('[data-region="version"] [data-region="saved-by"]').allInnerTexts();
  check(savers.length > 0 && savers.every((one) => one === `by ${email}`), "each saved one says who saved it", `${savers.length}, ${JSON.stringify([...new Set(savers)])}`);
  // The newest version holding exactly one card: before the second was added.
  let restoring;
  // Ten are listed at first, and more as the last of them is reached.
  for (let n = 0; restoring === undefined && (await until(a, async () => (await versions.count()) > n, 5_000)); n++) {
    const version = versions.nth(n);
    await version.locator('[data-region="preview-toggle"]').click();
    const preview = version.locator('[data-region="preview"] pre');
    await until(a, async () => (await preview.count()) === 1 && !(await preview.innerText()).startsWith("Reading"), 10_000);
    try {
      const deck = JSON.parse(await preview.innerText());
      if (deck.cards?.length === 1 && deck.cards[0].back === want) restoring = { n, deck };
    } catch {
      // not a deck at that moment
    }
    await version.locator('[data-region="preview-toggle"]').click();
  }
  check(restoring !== undefined, "one of them is the deck with only its first card");
  if (restoring) {
    await versions.nth(restoring.n).locator('[data-region="restore"]').click();
    check(
      await until(a, async () => (await cardsIn(a)) === 1 && (await cardsIn(b)) === 1, 20_000),
      "restored: both tabs show that deck again",
      `${await cardsIn(a)} and ${await cardsIn(b)}`,
    );
    check(
      await until(b, async () => (await valueOf(b, 0, "back")) === want),
      "with its card as it was",
      JSON.stringify(await valueOf(b, 0, "back")),
    );
    check(await until(a, async () => (await parsed())?.cards?.length === 1, 15_000), "and the server holds it");
  }

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  console.log("\nthe file on the server:\n" + (await stored(NAME)));
} finally {
  await browser.close();
}
process.exit(finish());
