/**
 * The tutor and a structured document, for real: a real model, the real
 * chat, the person's own editor. The person works in an editor made for the
 * format -- a deck of cards, a beat's grid, a notebook's cells, a JSON
 * file -- and the tutor reads the same document as its JSON text (with a
 * description and a picture of the editor) and edits it by path, through the
 * same model the editor writes through.
 *
 *   1. it READS the deck: which card the person keeps missing, from the
 *      study counts in the file -- and asked not to, changes nothing
 *   2. it OFFERS to edit the deck: new cards, as a card in the chat that
 *      changes nothing until the person presses Apply; applied, they are
 *      marked as its own, and "undo the tutor's change" takes them back.
 *      Then the person lets it change their files without asking, and the
 *      rest is made as the tutor makes it
 *   3. while it edits a card, the person types into that card in another
 *      tab: both are kept
 *   4. a beat: it puts a snare on beats 2 and 4
 *   5. a notebook: it fixes a wrong function in a cell
 *   6. a plain JSON file: it sets a value
 *   7. a molecule one hydrogen short of methane: asked whether it is right,
 *      it says what is wrong (and changes nothing); asked to fix it, it adds
 *      the hydrogen, bonded, marked as its own -- and the kit says methane
 *
 * Needs the stack up and a real model key in the backend. Answers vary, so
 * the checks are on what the FILES hold, not on wording -- except (1), which
 * looks for the card's subject in the reply.
 *
 *   node e2e/browser/tutor-documents.mjs
 */
import { ask } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("tutordocs", { tabs: 2 });
const [a, b] = pages;
/** Until the tutor would be shown this file: its editor has registered it (development builds expose the registry). */
const shown = (page, name) =>
  until(page, () => page.evaluate((name) => window.__documents?.current?.path?.endsWith(name) ?? false, name), 30_000);
const json = async (name) => {
  try {
    return JSON.parse((await stored(name)) ?? "");
  } catch {
    return undefined;
  }
};

const DECK = `bio-${stamp}.cards`;
const BEAT = `groove-${stamp}.beat`;
const NB = `area-${stamp}.ipynb`;
const CONF = `settings-${stamp}.tree.json`;
const MOL = `methane-${stamp}.molecule`;
const atom = (id, element, x, y) => ({ id, element, x, y, charge: 0, by: "" });
const bond = (id, a, b) => ({ id, a, b, order: 1, by: "" });
const molecule = {
  name: "Methane",
  notes: "",
  atoms: [atom("c", "C", 360, 220), atom("h1", "H", 360, 170), atom("h2", "H", 310, 220), atom("h3", "H", 410, 220)],
  bonds: [bond("b1", "c", "h1"), bond("b2", "c", "h2"), bond("b3", "c", "h3")],
};

const card = (id, front, back, box, seen, missed) => ({ id, front, back, hint: "", box, seen, missed, by: "" });
const deck = {
  title: "Cell biology",
  about: "For Friday's quiz",
  cards: [
    card("m1", "What does the mitochondrion do?", "Makes ATP by cellular respiration", 4, 6, 0),
    card("g1", "What does the Golgi apparatus do?", "Modifies, sorts and packages proteins", 1, 7, 5),
    card("r1", "What do ribosomes do?", "Build proteins", 3, 4, 1),
  ],
};
const steps = (on) => Array.from({ length: 16 }, (_, n) => (on.includes(n) ? 1 : 0));
const track = (id, name, sound, on) =>
  `    {"id": "${id}", "name": "${name}", "sound": "${sound}", "volume": 0.8, "mute": false, "steps": [${steps(on).join(", ")}]}`;
const beat = `{
  "title": "First groove",
  "tempo": 96,
  "length": 16,
  "scale": "minor-pentatonic",
  "root": "A",
  "tracks": [
${[track("k", "Kick", "kick", [0, 8]), track("s", "Snare", "snare", []), track("h", "Hats", "hat", [0, 2, 4, 6, 8, 10, 12, 14])].join(",\n")}
  ]
}
`;
const notebook = JSON.stringify(
  {
    cells: [
      { cell_type: "markdown", id: "intro", metadata: {}, source: ["# Circles\n", "The area of a circle of radius r."] },
      {
        cell_type: "code",
        execution_count: null,
        id: "area",
        metadata: {},
        outputs: [],
        source: ["def area(r):\n", "    return 3.14159 * r * 2\n", "\n", "print(area(2))"],
      },
    ],
    metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  },
  null,
  1,
);

try {
  await create(DECK, `${JSON.stringify(deck, null, 2)}\n`);
  await create(BEAT, beat);
  await create(NB, `${notebook}\n`);
  await create(CONF, '{\n  "name": "demo",\n  "retries": 1,\n  "verbose": false\n}\n');
  await create(MOL, `${JSON.stringify(molecule, null, 2)}\n`);

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor reads the deck");
  await open(a, DECK);
  await a.locator('[data-region="deck"]:visible').first().waitFor({ timeout: 30_000 });
  await a.locator('[data-region="deck"]:visible').first().click({ position: { x: 20, y: 20 } });
  const before = await stored(DECK);
  check(await shown(a, DECK), "the tutor will be shown it");
  const told = await ask(a, "Which of my flashcards do I keep getting wrong? Just tell me -- don't change anything.");
  check(/golgi/i.test(told), "it names the card the study counts say is missed most", told.slice(0, 160));
  await a.waitForTimeout(1500);
  check((await stored(DECK)) === before, "and leaves the deck as it was");

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor offers new cards, and the person applies them");
  const asked = await stored(DECK);
  await ask(a, "Please add two new flashcards to my deck to help me with the Golgi apparatus.");
  const offered = a.locator('[data-region="tool-proposal"][data-tool="edit_document"][data-state="offered"]');
  check(await until(a, async () => (await offered.count()) >= 1, 30_000), "its change is a card to apply");
  check((await stored(DECK)) === asked, "and nothing has changed before the person applies it");
  for (let n = 0; n < 4 && (await offered.count()) > 0; n++) {
    await offered.first().locator('[data-region="proposal-apply"]').click();
    await a.waitForTimeout(400);
  }
  check(
    (await a.locator('[data-region="tool-proposal"][data-tool="edit_document"][data-state="applied"]').count()) >= 1,
    "Apply makes it, and the card says so",
  );
  check(
    await until(a, async () => ((await json(DECK))?.cards ?? []).filter((one) => one.by === "tutor").length >= 1, 120_000),
    "new cards are in the file, marked as the tutor's",
    JSON.stringify(((await json(DECK))?.cards ?? []).map((one) => [one.front, one.by])),
  );
  const now = (await json(DECK))?.cards ?? [];
  check(
    deck.cards.every((mine) => JSON.stringify(now.find((one) => one.id === mine.id)) === JSON.stringify(mine)),
    "the person's cards are untouched",
    `${now.length} cards: ${now.map((one) => one.id).join(", ")}`,
  );
  check(
    await until(a, async () => (await a.locator('[data-region="tutor-badge"]:visible').count()) >= 1),
    "the deck's editor shows them as the tutor's",
  );
  // One click takes back one change; the tutor may have made its cards in more than one.
  for (let n = 0; n < 4 && (await a.locator('[data-region="undo-tutor"]:visible').count()) > 0; n++) {
    await a.locator('[data-region="undo-tutor"]:visible').first().click();
    await a.waitForTimeout(400);
  }
  check(
    await until(a, async () => ((await json(DECK))?.cards ?? []).every((one) => one.by !== "tutor"), 20_000),
    "and 'undo the tutor's change' takes them back",
    JSON.stringify(((await json(DECK))?.cards ?? []).map((one) => one.id)),
  );

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nthe person lets the tutor change their files without asking");
  await a.locator('[data-region="changes-without-asking"]').first().click();
  check(
    (await a.locator('[data-region="changes-without-asking"]').first().getAttribute("aria-pressed")) === "true" &&
      (await a.evaluate(() => localStorage.getItem("tutor:changes-without-asking"))) === "true",
    "the switch is on, and kept in this browser",
  );

  console.log("\nthe tutor edits a card while the person types into it, in another tab");
  await open(b, DECK);
  // The ribosomes card, wherever it is now.
  const fronts = await b.locator('[data-region="card-front"]:visible').evaluateAll((all) => all.map((one) => one.value));
  const backB = b.locator('[data-region="card-back"]:visible').nth(fronts.findIndex((one) => /ribosomes/i.test(one)));
  await backB.waitFor({ timeout: 30_000 });
  const asking = ask(a, "Rewrite the FRONT of my ribosomes card so it asks where ribosomes are found instead. Don't touch its back.");
  await a.waitForTimeout(2500);
  await backB.click();
  await b.keyboard.press("End");
  await b.keyboard.type(" -- from amino acids, read off mRNA", { delay: 120 });
  await asking;
  const ribosomes = async () => ((await json(DECK))?.cards ?? []).find((one) => one.id === "r1");
  check(
    await until(a, async () => !/what do ribosomes do/i.test((await ribosomes())?.front ?? "what do ribosomes do"), 120_000),
    "the tutor's new front is in the file",
    (await ribosomes())?.front,
  );
  check(
    await until(a, async () => ((await ribosomes())?.back ?? "").endsWith("-- from amino acids, read off mRNA")),
    "and so is everything the person typed into the back meanwhile",
    (await ribosomes())?.back,
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\na beat");
  await open(a, BEAT);
  await a.locator('[data-region="beat"]:visible').first().waitFor({ timeout: 30_000 });
  await a.locator('[data-region="beat"]:visible').first().click({ position: { x: 20, y: 20 } });
  check(await shown(a, BEAT), "the tutor will be shown it");
  await ask(a, "Can you put a snare hit on beats 2 and 4 of my groove? (That's steps 4 and 12, counting from 0.)");
  const snare = async () => ((await json(BEAT))?.tracks ?? []).find((one) => one.id === "s")?.steps ?? [];
  check(
    await until(a, async () => {
      const on = await snare();
      return on[4] === 1 && on[12] === 1;
    }, 120_000),
    "the snare is on steps 4 and 12",
    JSON.stringify(await snare()),
  );
  check(
    JSON.stringify(((await json(BEAT))?.tracks ?? []).find((one) => one.id === "k")?.steps) === JSON.stringify(steps([0, 8])),
    "and the kick is as it was",
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\na notebook");
  await open(a, NB);
  await a.locator('[data-region="notebook"]:visible').first().waitFor({ timeout: 30_000 });
  await a.locator('[data-region="cell-source"]:visible').nth(1).click();
  check(await shown(a, NB), "the tutor will be shown it");
  const fixReply = await ask(a, "My area function gives the wrong answer. Please fix it in my notebook.");
  const source = async () => [((await json(NB))?.cells ?? []).find((one) => one.id === "area")?.source ?? []].flat().join("");
  /**
   * Fixed -- or, being a tutor in a course, pointed at exactly what is wrong
   * and left the fix to them, which it is told it may do and sometimes does.
   */
  const fixed = await until(a, async () => /r\s*\*\*\s*2|r\s*\*\s*r|pow\(r/.test(await source()), 60_000);
  check(
    fixed || /r²|r\^2|r\s*\*\*\s*2|squar|πr|pi\s*r/i.test(fixReply),
    fixed ? "the cell now squares the radius" : "it points at what is wrong (and leaves the fix to them)",
    `${JSON.stringify(await source())} -- the tutor said: ${fixReply.slice(0, 300)}`,
  );
  check(((await json(NB))?.cells ?? []).length === 2 && (await json(NB))?.nbformat === 4, "and the file is still the notebook, two cells");

  // ── 6 ───────────────────────────────────────────────────────────────────
  console.log("\na plain JSON file");
  await open(a, CONF);
  await a.locator(".document .text-editor .monaco-editor:visible").first().waitFor({ timeout: 30_000 });
  await a.locator(".document .text-editor .monaco-editor:visible").first().click({ position: { x: 200, y: 10 } });
  check(await shown(a, CONF), "the tutor will be shown it");
  await ask(a, "Please set retries to 5 in this settings file.");
  check(
    await until(a, async () => (await json(CONF))?.retries === 5, 120_000),
    "retries is 5 in the file",
    JSON.stringify(await json(CONF)),
  );
  check((await json(CONF))?.name === "demo" && (await json(CONF))?.verbose === false, "and the rest is as it was");

  // ── 7 ───────────────────────────────────────────────────────────────────
  console.log("\na molecule");
  await open(a, MOL);
  await a.locator('[data-region="molecule-canvas"]:visible').first().waitFor({ timeout: 30_000 });
  await a.locator('[data-region="molecule-name"]:visible').first().click();
  check(await shown(a, MOL), "the tutor will be shown it");
  const molBefore = await stored(MOL);
  const judged = await ask(a, "Is my methane molecule right? Just tell me -- don't change it.");
  check(/carbon|C\b/i.test(judged) && /hydrogen|bond|four|4|three|3/i.test(judged), "it says what is wrong: the carbon is a bond (a hydrogen) short", judged.slice(0, 200));
  await a.waitForTimeout(1500);
  check((await stored(MOL)) === molBefore, "and leaves the molecule as it was");
  await ask(a, "Please fix it for me.");
  const atoms = async () => (await json(MOL))?.atoms ?? [];
  check(
    await until(a, async () => (await atoms()).filter((one) => one.element === "H").length === 4, 120_000),
    "it adds the fourth hydrogen",
    JSON.stringify((await atoms()).map((one) => `${one.id}:${one.element}:${one.by}`)),
  );
  check(
    await until(a, async () => {
      const file = await json(MOL);
      const added = (file?.atoms ?? []).find((one) => one.element === "H" && !["h1", "h2", "h3"].includes(one.id));
      return added !== undefined && (file?.bonds ?? []).some((one) => [one.a, one.b].includes(added.id) && [one.a, one.b].includes("c"));
    }),
    "bonded to the carbon",
  );
  check(await until(a, async () => /methane/i.test(await a.locator('[data-region="recognised"]:visible').innerText().catch(() => ""))), "and the kit now says methane");

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
