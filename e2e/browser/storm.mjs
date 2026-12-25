/**
 * A storm: `PEOPLE` tabs (2 unless said; each its own Yjs client, so a
 * group of students as far as the shared text is concerned) editing one file
 * as fast as the UI lets them, all at once, for `SECONDS` each -- a JSON
 * file through its text and its tree, a notebook through its cells, a
 * flashcard deck through its cards, a beat through its grid, a circuit
 * through its breadboard, a molecule through its model kit, a whiteboard's
 * math tools (worked steps and a number line) through their own controls.
 * Every action is a real click or keystroke. `ONLY=deck,beat` runs some of
 * them; `ONLY=board` the board's.
 *
 * What must hold afterwards, for each: every tab shows the same thing, the
 * server stored that, and it is valid -- a notebook Jupyter would open, a
 * deck, beat, circuit, molecule or board whose every item reads, or JSON that parses. (Plain JSON is allowed to end with a problem in it: a
 * person can type anything into its text, and the rare collision settling
 * cannot take back is shown in the tree for a person to fix. It is
 * counted, not failed.)
 *
 *   node e2e/browser/storm.mjs              # from the repo root, with the stack up
 *   SECONDS=90 node e2e/browser/storm.mjs   # longer
 *   PEOPLE=5 node e2e/browser/storm.mjs     # a group
 *   PEOPLE=5 SEPARATE=1 node e2e/browser/storm.mjs   # each in a browser of their own
 *   RECORD=/tmp/run.json ONLY=molecule node e2e/browser/storm.mjs
 *       # every tab's history of the molecule's document, for
 *       # `node e2e/browser/replay-history.mjs /tmp/run.molecule.json`
 */
import { editorText, enter, newContext } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const SECONDS = Number(process.env.SECONDS ?? 40);
const PEOPLE = Number(process.env.PEOPLE ?? 2);
const ONLY = process.env.ONLY?.split(",");
const runs = (part) => ONLY === undefined || ONLY.includes(part);
/**
 * `SEPARATE=1`: each person in a browser of their own (a context: its own
 * storage), as a group of students is -- rather than tabs of one browser,
 * which share the outbox's stored bytes.
 */
const SEPARATE = process.env.SEPARATE === "1";
const { browser, pages, errors, create, stored, open, stamp, email } = await session("storm", { tabs: SEPARATE ? 1 : PEOPLE });
if (SEPARATE)
  for (let n = 1; n < PEOPLE; n++) {
    const page = await enter(await newContext(browser), { email, activity: "week-1-python" });
    const name = String.fromCharCode(65 + n);
    page.on("pageerror", (error) => errors.push(`${name}: ${error.message}`));
    pages.push(page);
  }
const [a, b] = pages;
const NAMES = pages.map((_, n) => String.fromCharCode(65 + n));
/** Every tab's answer the same, and that answer. */
const agree = async (read) => {
  const all = await Promise.all(pages.map(read));
  const first = JSON.stringify(all[0]);
  return { same: all.every((one) => JSON.stringify(one) === first), first: all[0], all };
};

let seed = Number(process.env.SEED ?? 7);
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const words = ["alpha", "beta", "x", "notes", "é", "42", "zz", "and so on"];

/** Each tab, acting until the time is up; what each did, counted. */
const storm = async (act) => {
  const done = { failed: 0, ...Object.fromEntries(NAMES.map((name) => [name, 0])) };
  const deadline = Date.now() + SECONDS * 1000;
  await Promise.all(
    pages.map(async (page, n) => {
      while (Date.now() < deadline) {
        try {
          await act(page);
          done[NAMES[n]]++;
        } catch {
          done.failed++;
          await page.keyboard.press("Escape").catch(() => undefined);
        }
      }
    }),
  );
  return done;
};

/**
 * `RECORD=<path>`: each tab's history of a section's file, for replaying
 * offline (`e2e/browser/replay-history.mjs`) -- written to <path> with the
 * section's name before its extension, e.g. run.beat.json.
 */
const record = async (section, name) => {
  if (!process.env.RECORD) return;
  const { writeFileSync } = await import("node:fs");
  // Every room each tab has open, by entry: run one section (`ONLY=`) and that is the section's file.
  const histories = await Promise.all(pages.map((page) => page.evaluate(() => window.__updates ?? {})));
  const target = process.env.RECORD.replace(/(\.json)?$/, `.${section}.json`);
  writeFileSync(target, JSON.stringify({ file: await stored(name), names: NAMES, histories }));
  console.log(`  recorded to ${target}`);
};

/** Open a file in every tab, the first first. */
const openAll = async (name, ready) => {
  for (const page of pages) {
    await open(page, name);
    await until(page, () => ready(page), 30_000);
  }
  return (await agree(async (page) => ready(page))).first === true;
};
const tally = (done) =>
  `  actions: ${NAMES.map((name) => `${name} ${done[name]}`).join(", ")}, missed ${done.failed}`;

try {
  if (runs("json")) {
  // ── JSON ──────────────────────────────────────────────────────────────────
  const JSON_NAME = `storm-${stamp}.tree.json`;
  const INITIAL = JSON.stringify(
    { title: "storm", notes: "", count: 1, flag: true, owner: { name: "sam", age: 30 }, items: [1, 2, 3] },
    null,
    2,
  );
  console.log(`\nJSON: ${PEOPLE} tabs, text and tree, for ${SECONDS}s`);
  await create(JSON_NAME, INITIAL);
  check(
    await openAll(JSON_NAME, async (page) => (await page.locator('[data-region="json-tree"]').count()) > 0 && (await editorText(page)).includes('"storm"')),
    "every tab has the file, with its tree",
  );
  const node = (page, path) => page.locator(`[data-region="json-tree"] [data-region="json-node"][data-path="${path}"]`).first();
  const jsonActs = [
    // Typing into a string in the text, a key at a time.
    async (page) => {
      await page.locator(".monaco-editor").first().click({ position: { x: 200, y: 10 }, timeout: 2000 });
      await page.keyboard.press("Control+Home");
      await page.keyboard.press("Control+f");
      // Strings the tree never replaces: a find that matches nothing would type at the top of the file.
      await page.keyboard.insertText(pick(['"notes": "', '"name": "']));
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.type(` ${pick(words)}`, { delay: 15 });
    },
    // Setting a value in the tree.
    async (page) => {
      const [path, value] = pick([
        ["count", String(Math.floor(random() * 100))],
        ["owner.age", String(Math.floor(random() * 90))],
        ["title", pick(words.filter((word) => !/^\d+$/.test(word)))],
      ]);
      await node(page, path).locator('[data-region="json-value"]').first().click({ timeout: 2000 });
      await page.locator('[data-region="json-value-input"]').fill(value, { timeout: 2000 });
      await page.keyboard.press("Enter");
    },
    // Adding to the list, and taking from it.
    async (page) => {
      await node(page, "items").locator('[data-region="json-add"]').first().click({ force: true, timeout: 2000 });
    },
    async (page) => {
      const items = page.locator('[data-region="json-tree"] [data-region="json-node"][data-path^="items."]');
      const count = await items.count();
      if (count < 2) return;
      await items.nth(Math.floor(random() * count)).locator('[data-region="json-remove"]').first().click({ force: true, timeout: 2000 });
    },
  ];
  const jsonDone = await storm((page) => pick(jsonActs)(page));
  console.log(tally(jsonDone));
  const same = async () => {
    const tabs = await agree(editorText);
    return tabs.same && tabs.first === (await stored(JSON_NAME));
  };
  if (!check(await until(a, same, 20_000), "every tab and the server end on the same text")) {
    for (const [n, page] of pages.entries()) console.log(`${NAMES[n]}:`, JSON.stringify(await editorText(page)));
    console.log("server:", JSON.stringify(await stored(JSON_NAME)));
  }
  const jsonFinal = await stored(JSON_NAME);
  let parses = true;
  try {
    JSON.parse(jsonFinal);
  } catch {
    parses = false;
  }
  console.log(`  it ${parses ? "parses" : "has a problem, shown in the tree"}:\n${jsonFinal.replace(/^/gm, "    ")}`);
  check(parses || (await a.locator('[data-region="json-problems"]').isVisible()), "and it parses, or says where it does not");
  }

  if (runs("notebook")) {
  // ── Notebook ──────────────────────────────────────────────────────────────
  const NB_NAME = `storm-${stamp}.ipynb`;
  console.log(`\nnotebook: ${PEOPLE} tabs, cells, for ${SECONDS}s`);
  await create(NB_NAME);
  check(await openAll(NB_NAME, async (page) => (await page.locator('[data-region="cell"]').count()) === 1), "every tab has the notebook");
  const cells = (page) => page.locator('[data-region="cell"]');
  const randomCell = async (page) => {
    const count = await cells(page).count();
    return { cell: cells(page).nth(Math.floor(random() * count)), count };
  };
  const notebookActs = [
    async (page) => {
      const { cell } = await randomCell(page);
      await cell.locator('[data-region="cell-source"]').click({ timeout: 2000 });
      await page.keyboard.press(pick(["Control+End", "Control+Home", "End", "ArrowDown"]));
      await page.keyboard.type(pick(["x = 1", " # note", "print(x)", "é", "\n", "for i in range(3):\n    pass"]), { delay: 12 });
    },
    async (page) => {
      const { cell } = await randomCell(page);
      await cell.locator('[data-region="cell-source"]').click({ timeout: 2000 });
      await page.keyboard.press("End");
      for (let n = 0; n < 3; n++) await page.keyboard.press("Backspace");
    },
    async (page) => {
      const adders = page.locator('[data-region="cell-adder"]');
      const adder = adders.nth(Math.floor(random() * (await adders.count())));
      await adder.locator(pick(['[data-region="add-code"]', '[data-region="add-markdown"]'])).click({ force: true, timeout: 2000 });
    },
    async (page) => {
      const { cell, count } = await randomCell(page);
      if (count > 2) await cell.locator('[data-region="cell-delete"]').click({ timeout: 2000 });
    },
    async (page) => {
      const { cell } = await randomCell(page);
      await cell.locator(pick(['[data-region="cell-up"]', '[data-region="cell-down"]'])).click({ timeout: 2000 });
    },
  ];
  const notebookDone = await storm((page) => pick(notebookActs)(page));
  console.log(tally(notebookDone));
  const sources = (page) => page.locator('[data-region="cell-source"]').evaluateAll((areas) => areas.map((one) => one.value));
  const notebookFinal = async () => {
    try {
      return JSON.parse((await stored(NB_NAME)) ?? "");
    } catch {
      return undefined;
    }
  };
  const joined = (cell) => (Array.isArray(cell.source) ? cell.source.join("") : cell.source);
  check(
    await until(
      a,
      async () => {
        const [tabs, file] = [await agree(sources), await notebookFinal()];
        return file !== undefined && tabs.same && JSON.stringify(tabs.first) === JSON.stringify(file.cells.map(joined));
      },
      20_000,
    ),
    "every tab and the server end on the same cells",
    `${(await sources(a)).length} cells`,
  );
  const final = await notebookFinal();
  const ids = (final?.cells ?? []).map((cell) => cell.id);
  const agreed = (await agree(sources)).same;
  if (process.env.DEBUG || final === undefined || !agreed) {
    for (const [n, page] of pages.entries()) console.log(`${NAMES[n]}:`, JSON.stringify(await sources(page)));
    console.log("file:", await stored(NB_NAME));
  }
  check(
    final !== undefined &&
      final.nbformat === 4 &&
      new Set(ids).size === ids.length &&
      final.cells.every(
        (cell) =>
          ["code", "markdown"].includes(cell.cell_type) &&
          (cell.cell_type === "code") === Array.isArray(cell.outputs) &&
          (Array.isArray(cell.source) ? cell.source.every((line) => typeof line === "string") : typeof cell.source === "string"),
      ),
    "and it is a notebook Jupyter would open: unique ids, each cell its kind's fields",
  );
  }

  // ── Deck ──────────────────────────────────────────────────────────────────
  if (runs("deck")) {
    const DECK = `storm-${stamp}.cards`;
    console.log(`\ndeck: ${PEOPLE} tabs, cards, for ${SECONDS}s`);
    await create(DECK);
    check(await openAll(DECK, async (page) => (await page.locator('[data-region="card"]:visible').count()) >= 1), "every tab has the deck");
    const cardsOf = (page) => page.locator('[data-region="card"]:visible');
    const someCard = async (page) => cardsOf(page).nth(Math.floor(random() * Math.max(1, await cardsOf(page).count())));
    const deckActs = [
      // Typing in a card's front, back or hint -- the same few cards, so people type in one at once.
      async (page) => {
        const card = await someCard(page);
        await card.locator(`[data-region="card-${pick(["front", "back", "back", "hint"])}"]`).click({ timeout: 2000 });
        await page.keyboard.press(pick(["End", "Home", "Control+End"]));
        await page.keyboard.type(pick([" cell", "ATP", ' "quoted"', "é", " and so on", "\n", "x"]), { delay: 12 });
      },
      async (page) => {
        const card = await someCard(page);
        await card.locator('[data-region="card-back"]').click({ timeout: 2000 });
        await page.keyboard.press("End");
        for (let n = 0; n < 2; n++) await page.keyboard.press("Backspace");
      },
      async (page) => {
        const adders = page.locator('[data-region="add-card"]:visible');
        await adders.nth(Math.floor(random() * (await adders.count()))).click({ force: true, timeout: 2000 });
      },
      async (page) => {
        if ((await cardsOf(page).count()) > 3) await (await someCard(page)).locator('[data-region="card-delete"]').click({ timeout: 2000 });
      },
      async (page) => {
        await (await someCard(page)).locator(pick(['[data-region="card-up"]', '[data-region="card-down"]'])).click({ timeout: 2000 });
      },
      // Studying: grading changes a card's box, seen and missed.
      async (page) => {
        await page.locator('[data-region="mode-study"]:visible').first().click({ timeout: 2000 });
        await page.locator('[data-region="study-flip"]:visible').first().click({ timeout: 2000 });
        await page.locator(`[data-region="study-${pick(["got", "missed"])}"]:visible`).first().click({ timeout: 2000 });
        await page.locator('[data-region="mode-edit"]:visible').first().click({ timeout: 2000 });
      },
    ];
    const deckDone = await storm((page) => pick(deckActs)(page));
    console.log(tally(deckDone));
    for (const page of pages) await page.locator('[data-region="mode-edit"]:visible').first().click({ timeout: 2000 }).catch(() => undefined);
    const shownCards = (page) =>
      cardsOf(page).evaluateAll((all) =>
        all.map((card) => [card.dataset.card, card.querySelector('[data-region="card-front"]')?.value, card.querySelector('[data-region="card-back"]')?.value]),
      );
    const deckFile = async () => {
      try {
        return JSON.parse((await stored(DECK)) ?? "");
      } catch {
        return undefined;
      }
    };
    check(
      await until(
        a,
        async () => {
          const [tabs, file] = [await agree(shownCards), await deckFile()];
          return file !== undefined && tabs.same && JSON.stringify(tabs.first) === JSON.stringify(file.cards.map((one) => [one.id, one.front, one.back]));
        },
        20_000,
      ),
      "every tab and the server end on the same cards",
      `${(await shownCards(a)).length} cards`,
    );
    const deck = await deckFile();
    const cardIds = (deck?.cards ?? []).map((one) => one.id);
    if (deck === undefined || process.env.DEBUG) console.log("file:", await stored(DECK));
    check(
      deck !== undefined &&
        new Set(cardIds).size === cardIds.length &&
        deck.cards.every((one) => typeof one.id === "string" && ["front", "back", "hint"].every((key) => typeof one[key] === "string") && one.box >= 1 && one.box <= 5),
      "and it is a deck: every card reads, ids unique, boxes 1-5",
    );
  }

  // ── Beat ──────────────────────────────────────────────────────────────────
  if (runs("beat")) {
    const BEAT = `storm-${stamp}.beat`;
    console.log(`\nbeat: ${PEOPLE} tabs, grid, for ${SECONDS}s`);
    await create(BEAT);
    check(await openAll(BEAT, async (page) => (await page.locator('[data-region="track"]:visible').count()) >= 1), "every tab has the beat");
    const tracksOf = (page) => page.locator('[data-region="track"]:visible');
    const someTrack = async (page) => tracksOf(page).nth(Math.floor(random() * Math.max(1, await tracksOf(page).count())));
    const beatActs = [
      // Steps: the same few, so people toggle one at once.
      async (page) => {
        const cells = (await someTrack(page)).locator('[data-region="step"]');
        await cells.nth(Math.floor(random() * Math.min(32, await cells.count()))).click({ timeout: 2000 });
      },
      async (page) => {
        const cells = (await someTrack(page)).locator('[data-region="step"]');
        await cells.nth(Math.floor(random() * Math.min(32, await cells.count()))).click({ timeout: 2000 });
      },
      async (page) => {
        await (await someTrack(page)).locator('[data-region="track-name"]').click({ timeout: 2000 });
        await page.keyboard.press("End");
        await page.keyboard.type(pick([" x", " (ER)", "é", ' "a"']), { delay: 12 });
      },
      async (page) => {
        await page.locator('[data-region="add-track"]:visible').first().click({ timeout: 2000 });
      },
      async (page) => {
        if ((await tracksOf(page).count()) > 4) await (await someTrack(page)).locator('[data-region="track-delete"]').click({ timeout: 2000 });
      },
      async (page) => {
        await (await someTrack(page)).locator(pick(['[data-region="track-up"]', '[data-region="track-down"]'])).click({ timeout: 2000 });
      },
      async (page) => {
        await page.locator('[data-region="tempo"]:visible').first().evaluate((input, value) => {
          input.value = String(value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
        }, 60 + Math.floor(random() * 120));
      },
    ];
    const beatDone = await storm((page) => pick(beatActs)(page));
    console.log(tally(beatDone));
    const shownTracks = (page) =>
      tracksOf(page).evaluateAll((all) =>
        all.map((track) => [
          track.dataset.id,
          track.querySelector('[data-region="track-name"]')?.value,
          [...track.querySelectorAll('[data-region="step"][data-on="true"]')]
            .map((cell) => `${cell.dataset.step}${cell.dataset.degree === undefined ? "" : `:${cell.dataset.degree}`}`)
            .sort()
            .join(","),
        ]),
      );
    const beatFile = async () => {
      try {
        return JSON.parse((await stored(BEAT)) ?? "");
      } catch {
        return undefined;
      }
    };
    const onIn = (track) =>
      track.steps
        .map((step, n) => {
          const drum = ["kick", "snare", "hat", "clap"].includes(track.sound);
          // A drum's step is on at 1; a melodic one at any degree, 0 -- the root -- included.
          if (drum) return step === 1 ? `${n}` : undefined;
          return step === null || step === undefined ? undefined : `${n}:${step}`;
        })
        .filter((one) => one !== undefined)
        .sort()
        .join(",");
    check(
      await until(
        a,
        async () => {
          const [tabs, file] = [await agree(shownTracks), await beatFile()];
          return file !== undefined && tabs.same && JSON.stringify(tabs.first) === JSON.stringify(file.tracks.map((one) => [one.id, one.name, onIn(one)]));
        },
        20_000,
      ),
      "every tab and the server end on the same tracks and steps",
      `${(await shownTracks(a)).length} tracks`,
    );
    {
      const [tabs, file] = [await agree(shownTracks), await beatFile()];
      const fromFile = (file?.tracks ?? []).map((one) => [one.id, one.name, onIn(one)]);
      const differ = tabs.first.findIndex((one, n) => JSON.stringify(one) !== JSON.stringify(fromFile[n]));
      if (!tabs.same) for (const [n, all] of tabs.all.entries()) console.log(`  ${NAMES[n]}: ${JSON.stringify(all).slice(0, 400)}`);
      if (!tabs.same || differ >= 0)
        console.log(`  tabs agree: ${tabs.same}; first difference at track ${differ}: tab ${JSON.stringify(tabs.first[differ])} file ${JSON.stringify(fromFile[differ])} (${file?.tracks?.[differ]?.sound})`);
    }
    const beat = await beatFile();
    const trackIds = (beat?.tracks ?? []).map((one) => one.id);
    if (beat === undefined || process.env.DEBUG) console.log("file:", await stored(BEAT));
    check(
      beat !== undefined &&
        new Set(trackIds).size === trackIds.length &&
        typeof beat.tempo === "number" &&
        beat.tracks.every((one) => typeof one.name === "string" && Array.isArray(one.steps) && one.steps.length === beat.length),
      "and it is a beat: every track reads, ids unique, every step there",
    );
    await record("beat", BEAT);
  }

  // ── Circuit ───────────────────────────────────────────────────────────────
  if (runs("circuit")) {
    const CIRCUIT = `storm-${stamp}.circuit`;
    console.log(`\ncircuit: ${PEOPLE} tabs, breadboard, for ${SECONDS}s`);
    await create(CIRCUIT);
    // Parts inside the circuit that shows: a straight wire's own box has no height, so it never counts as ":visible".
    const partsIn = (page) => page.locator('[data-region="circuit"]:visible [data-region="part"]');
    check(await openAll(CIRCUIT, async (page) => (await partsIn(page).count()) >= 4), "every tab has the circuit");
    const dot = async (page, x, y) => {
      const box = await page.locator(`[data-region="grid-point"][data-x="${x}"][data-y="${y}"]:visible`).first().boundingBox({ timeout: 2000 });
      return [box.x + box.width / 2, box.y + box.height / 2];
    };
    const dragOn = async (page, [x1, y1], [x2, y2]) => {
      await page.mouse.move(x1, y1);
      await page.mouse.down();
      await page.mouse.move(x2, y2, { steps: 5 });
      await page.mouse.up();
    };
    /** Click a part's middle, where its symbol is: selects it. */
    const selectSome = async (page) => {
      const count = await partsIn(page).count();
      if (count === 0) return false;
      const box = await partsIn(page).nth(Math.floor(random() * count)).boundingBox({ timeout: 2000 });
      if (!box) return false;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      return page.locator('[data-region="inspector"]:visible').first().waitFor({ timeout: 1500 }).then(() => true, () => false);
    };
    // Parts on a few rows, so people place and drag onto the same points.
    const spot = () => [Math.floor(random() * 12), 1 + Math.floor(random() * 6)];
    const circuitActs = [
      async (page) => {
        await page.locator(`[data-region="place-kind"][data-kind="${pick(["wire", "wire", "resistor", "bulb", "battery", "switch"])}"]:visible`).first().click({ timeout: 2000 });
        const [x, y] = spot();
        await dragOn(page, await dot(page, x, y), await dot(page, Math.min(13, x + 1 + Math.floor(random() * 2)), y));
      },
      async (page) => {
        if (!(await selectSome(page))) return;
        await page.locator('[data-region="part-label"]:visible').first().click({ timeout: 2000 });
        await page.keyboard.press("End");
        await page.keyboard.type(pick([" A", "é", ' "x"', " 2"]), { delay: 12 });
        await page.keyboard.press("Escape");
      },
      async (page) => {
        if (!(await selectSome(page))) return;
        const value = page.locator('[data-region="part-value"]:visible').first();
        if ((await value.count()) === 0) return;
        await value.fill(String(pick([1, 3, 5, 10, 20])), { timeout: 2000 });
        await value.press("Enter");
      },
      async (page) => {
        if (!(await selectSome(page))) return;
        const flip = page.locator('[data-region="switch-flip"]:visible').first();
        if ((await flip.count()) > 0) await flip.click({ timeout: 2000 });
      },
      async (page) => {
        if (!(await selectSome(page))) return;
        const end = page.locator(`[data-region="part-end"][data-end="${pick(["from", "to"])}"]:visible`).first();
        const box = await end.boundingBox({ timeout: 2000 });
        const [x, y] = spot();
        await dragOn(page, [box.x + box.width / 2, box.y + box.height / 2], await dot(page, x, y));
      },
      async (page) => {
        if ((await partsIn(page).count()) <= 5 || !(await selectSome(page))) return;
        await page.locator('[data-region="part-delete"]:visible').first().click({ timeout: 2000 });
      },
    ];
    const circuitDone = await storm((page) => pick(circuitActs)(page));
    console.log(tally(circuitDone));
    const shownParts = (page) =>
      partsIn(page).evaluateAll((all) => all.map((part) => [part.dataset.id, part.dataset.kind, part.dataset.from, part.dataset.to, part.dataset.label, part.dataset.closed]));
    const circuitFile = async () => {
      try {
        return JSON.parse((await stored(CIRCUIT)) ?? "");
      } catch {
        return undefined;
      }
    };
    const fromFile = (file) =>
      (file?.parts ?? []).map((one) => [one.id, one.kind, one.from.join(","), one.to.join(","), one.label, String(one.closed)]);
    check(
      await until(
        a,
        async () => {
          const [tabs, file] = [await agree(shownParts), await circuitFile()];
          return file !== undefined && tabs.same && JSON.stringify(tabs.first) === JSON.stringify(fromFile(file));
        },
        20_000,
      ),
      "every tab and the server end on the same parts, where they are, labels and switches",
      `${(await shownParts(a)).length} parts`,
    );
    {
      const [tabs, file] = [await agree(shownParts), await circuitFile()];
      if (!tabs.same) for (const [n, all] of tabs.all.entries()) console.log(`  ${NAMES[n]}: ${JSON.stringify(all).slice(0, 400)}`);
      if (!tabs.same || JSON.stringify(tabs.first) !== JSON.stringify(fromFile(file))) console.log(`  file: ${JSON.stringify(fromFile(file)).slice(0, 600)}`);
    }
    const circuit = await circuitFile();
    const ids = (circuit?.parts ?? []).map((one) => one.id);
    if (circuit === undefined || process.env.DEBUG) console.log("file:", await stored(CIRCUIT));
    check(
      circuit !== undefined &&
        new Set(ids).size === ids.length &&
        circuit.parts.every(
          (one) => typeof one.label === "string" && [one.from, one.to].every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isInteger)),
        ),
      "and it is a circuit: every part reads, ids unique, every end a point",
    );
  }

  // ── Molecule ──────────────────────────────────────────────────────────────
  if (runs("molecule")) {
    const MOL = `storm-${stamp}.molecule`;
    console.log(`\nmolecule: ${PEOPLE} tabs, model kit, for ${SECONDS}s`);
    await create(MOL);
    check(await openAll(MOL, async (page) => (await page.locator('[data-region="atom"]:visible').count()) >= 1), "every tab has the molecule");
    const atomsOf = (page) => page.locator('[data-region="atom"]:visible .ball');
    const someAtom = async (page) => atomsOf(page).nth(Math.floor(random() * Math.max(1, await atomsOf(page).count())));
    const center = async (locator) => {
      const box = await locator.boundingBox({ timeout: 2000 });
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    /** A point on the canvas, somewhere a person might click. */
    const somewhere = async (page) => {
      const box = await page.locator('[data-region="molecule-canvas"]:visible').boundingBox({ timeout: 2000 });
      return { x: box.x + 30 + random() * (box.width - 60), y: box.y + 30 + random() * (box.height - 60) };
    };
    const dragFrom = async (page, from, to, shift = false) => {
      if (shift) await page.keyboard.down("Shift");
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 5 });
      await page.mouse.up();
      if (shift) await page.keyboard.up("Shift");
    };
    const tool = (page, name) => page.locator(`[data-region="tool-${name}"]:visible`).first().click({ timeout: 2000 });
    const moleculeActs = [
      // An atom of some element, placed.
      async (page) => {
        await page.locator(`[data-region="palette-element"][data-element="${pick(["C", "H", "O", "N"])}"]:visible`).first().click({ timeout: 2000 });
        const at = await somewhere(page);
        await page.mouse.click(at.x, at.y);
      },
      // A bond between two atoms -- the same few, so people bond one pair at once.
      async (page) => dragFrom(page, await center(await someAtom(page)), await center(await someAtom(page))),
      async (page) => dragFrom(page, await center(await someAtom(page)), await center(await someAtom(page))),
      // Out of an atom into space: a new atom, bonded.
      async (page) => dragFrom(page, await center(await someAtom(page)), await somewhere(page)),
      // A bond clicked: one order up.
      async (page) => {
        const bonds = page.locator('[data-region="bond"]:visible .hit');
        const count = await bonds.count();
        if (count > 0) await bonds.nth(Math.floor(random() * count)).click({ timeout: 2000, force: true });
      },
      // An atom moved (Shift-drag).
      async (page) => dragFrom(page, await center(await someAtom(page)), await somewhere(page), true),
      // An atom erased, while there are enough.
      async (page) => {
        if ((await atomsOf(page).count()) <= 4) return;
        await tool(page, "erase");
        await (await someAtom(page)).click({ timeout: 2000, force: true });
        await tool(page, "build");
      },
      // Typing in the name, and hydrogens filled in.
      async (page) => {
        await page.locator('[data-region="molecule-name"]:visible').first().click({ timeout: 2000 });
        await page.keyboard.press("End");
        await page.keyboard.type(pick([" x", "é", " (acid)", ' "a"']), { delay: 12 });
      },
      async (page) => page.locator('[data-region="fill-hydrogens"]:visible').first().click({ timeout: 2000 }),
    ];
    const moleculeDone = await storm(async (page) => {
      await pick(moleculeActs)(page);
      // A gesture left half-done by a failed step is put down.
      await page.mouse.up().catch(() => undefined);
    });
    console.log(tally(moleculeDone));
    for (const page of pages) await tool(page, "build").catch(() => undefined);
    const shown = (page) =>
      page.evaluate(() => ({
        atoms: [...document.querySelectorAll('[data-region="atom"]')].map((one) => `${one.dataset.id}:${one.dataset.element}`),
        bonds: [...document.querySelectorAll('[data-region="bond"]')].map((one) => `${one.dataset.id}:${one.dataset.order}`),
      }));
    const molFile = async () => {
      try {
        return JSON.parse((await stored(MOL)) ?? "");
      } catch {
        return undefined;
      }
    };
    const fromFile = (file) => ({ atoms: file.atoms.map((one) => `${one.id}:${one.element}`), bonds: file.bonds.map((one) => `${one.id}:${one.order}`) });
    /** Bonds that point at an atom the file does not have, or double another pair. */
    const untidy = (file) => {
      const ids = new Set(file.atoms.map((one) => one.id));
      const pairs = new Set();
      return file.bonds.filter((bond) => {
        const pair = [bond.a, bond.b].sort().join("-");
        const bad = !ids.has(bond.a) || !ids.has(bond.b) || pairs.has(pair);
        pairs.add(pair);
        return bad;
      });
    };
    // Settled, and tidied once quiet (two to four seconds, then once more for what the first tidy's writes leave).
    check(
      await until(
        a,
        async () => {
          const [tabs, file] = [await agree(shown), await molFile()];
          return file !== undefined && tabs.same && untidy(file).length === 0 && JSON.stringify(tabs.first) === JSON.stringify(fromFile(file));
        },
        30_000,
      ),
      "every tab and the server end on the same atoms and bonds",
      `${(await shown(a)).atoms.length} atoms, ${(await shown(a)).bonds.length} bonds`,
    );
    const molecule = await molFile();
    if (molecule === undefined || process.env.DEBUG) console.log("file:", await stored(MOL));
    {
      const tabs = await agree(shown);
      if (!tabs.same) for (const [n, all] of tabs.all.entries()) console.log(`  ${NAMES[n]}: ${JSON.stringify(all).slice(0, 400)}`);
      if (molecule) console.log(`  untidy in the file: ${JSON.stringify(untidy(molecule))}`);
      if (molecule && JSON.stringify(tabs.first) !== JSON.stringify(fromFile(molecule))) {
        // Which side is behind: what the tabs show and the file lacks, and the other way round,
        // and whether each tab's own text reads (a tab shows its last good molecule while it does not).
        const file = fromFile(molecule);
        const only = (from, to) => [...from.atoms.filter((one) => !to.atoms.includes(one)), ...from.bonds.filter((one) => !to.bonds.includes(one))];
        console.log(`  shown, not in the file: ${JSON.stringify(only(tabs.first, file))}`);
        console.log(`  in the file, not shown: ${JSON.stringify(only(file, tabs.first))}`);
        for (const [n, page] of pages.entries()) {
          const text = await page.evaluate(() => window.__documents?.current?.text()).catch(() => undefined);
          let reads = false;
          try {
            JSON.parse(text ?? "");
            reads = true;
          } catch {}
          console.log(`  ${NAMES[n]}'s text: ${reads ? "reads" : "does not read"}, ${text === (await stored(MOL)) ? "the same as" : "not the same as"} the file`);
          if (!reads || process.env.DEBUG) console.log(text);
        }
      }
    }
    await record("molecule", MOL);
    const atomIds = (molecule?.atoms ?? []).map((one) => one.id);
    check(
      molecule !== undefined &&
        typeof molecule.name === "string" &&
        new Set(atomIds).size === atomIds.length &&
        new Set(molecule.bonds.map((one) => one.id)).size === molecule.bonds.length &&
        molecule.bonds.every((one) => [1, 2, 3].includes(one.order)) &&
        untidy(molecule).length === 0,
      "and it is a molecule: ids unique, every bond between two of its atoms, no pair bonded twice",
    );
  }

  if (runs("board")) {
    // ── Board: worked steps and a number line ──────────────────────────────
    const BOARD = `storm-${stamp}.board`;
    console.log(`\nboard: ${PEOPLE} tabs, worked steps and a number line, for ${SECONDS}s`);
    await create(BOARD);
    const canvasOf = (page) => page.locator('[data-region="board"] .tl-canvas').first();
    const boardFile = async () => {
      try {
        return JSON.parse((await stored(BOARD)) ?? "");
      } catch {
        return undefined;
      }
    };
    const shapeIn = (file, type) => Object.values(file?.records ?? {}).find((one) => one.typeName === "shape" && one.type === type);
    await open(a, BOARD);
    await until(a, () => canvasOf(a).isVisible(), 30_000);
    await until(a, async () => (await boardFile())?.records?.["document:document"] !== undefined, 20_000);
    // The number line first: worked steps grow downwards as lines are added, into the space below them.
    await a.locator('[data-testid="board-add-numberline"]').click();
    await a.keyboard.press("Escape");
    await a.locator('[data-testid="board-add-steps"]').click();
    await a.locator('[data-region="step-latex"]').first().click();
    await a.keyboard.type("2x + 3 = 7", { delay: 20 });
    for (const line of ["2x = 4", "x = 2"]) {
      await a.keyboard.press("Enter");
      await a.keyboard.type(line, { delay: 20 });
    }
    await a.keyboard.press("Escape");
    await until(a, async () => shapeIn(await boardFile(), "steps") && shapeIn(await boardFile(), "numberline"), 20_000);
    const [stepsId, lineId] = [shapeIn(await boardFile(), "steps").id, shapeIn(await boardFile(), "numberline").id];
    const shapeOn = (page, id) => page.locator(`[data-region="board"] .tl-shape[data-shape-id="${id}"]`);
    check(
      await openAll(BOARD, async (page) => (await shapeOn(page, stepsId).count()) === 1 && (await shapeOn(page, lineId).count()) === 1),
      "every tab has the board, with both tools",
    );
    /** Into one shape's editing (out of the other's), as a person gets there: a double-click. */
    const editing = async (page, which) => {
      const region = which === "steps" ? '[data-region="step-add"]' : '[data-region="numberline-mode-point"]';
      if (await page.locator(region).isVisible()) return;
      await page.keyboard.press("Escape");
      const box = await shapeOn(page, which === "steps" ? stepsId : lineId).boundingBox();
      await page.mouse.dblclick(box.x + box.width / 2, box.y + 12);
      await page.locator(region).waitFor({ state: "visible", timeout: 2000 });
    };
    const someStep = async (page) => {
      const all = page.locator('[data-region="step"]');
      return all.nth(Math.floor(random() * (await all.count())));
    };
    /** Where `v` is on the number line (as made: -5 to 5, 520 wide, 28 in from each end). */
    const onLine = async (page, v) => {
      const box = await page.locator('[data-region="numberline"] svg').first().boundingBox();
      const zoom = box.width / 520;
      return { x: box.x + (28 + ((v + 5) / 10) * 464) * zoom, y: box.y + 52 * zoom };
    };
    const boardActs = [
      // Typing into a line's math, or its reason -- often the same line as somebody else.
      async (page) => {
        await editing(page, "steps");
        await (await someStep(page)).locator('[data-region="step-latex"]').click({ timeout: 2000 });
        await page.keyboard.press("End");
        await page.keyboard.type(pick([" + 1", "x", " = 2", "\\frac{1}{2}", "^2", " - y"]), { delay: 15 });
      },
      async (page) => {
        await editing(page, "steps");
        await (await someStep(page)).locator('[data-region="step-why"]').click({ timeout: 2000 });
        await page.keyboard.press("End");
        await page.keyboard.type(` ${pick(words)}`, { delay: 15 });
      },
      async (page) => {
        await editing(page, "steps");
        await page.locator('[data-region="step-add"]').click({ timeout: 2000 });
        await page.keyboard.type(pick(["x = 2", "2x = 4", "x^2 = 4"]), { delay: 15 });
      },
      async (page) => {
        await editing(page, "steps");
        if ((await page.locator('[data-region="step"]').count()) > 2)
          await (await someStep(page)).locator('[data-region="step-remove"]').click({ timeout: 2000 });
      },
      async (page) => {
        await editing(page, "steps");
        await (await someStep(page)).locator(`button[title="${pick(["Move up", "Move down"])}"]`).click({ timeout: 2000 });
      },
      // The number line: points added, dragged and toggled; intervals drawn; one labeled or deleted.
      async (page) => {
        await editing(page, "numberline");
        await page.locator('[data-region="numberline-mode-point"]').click({ timeout: 2000 });
        const at = await onLine(page, Math.floor(random() * 11) - 5);
        await page.mouse.click(at.x, at.y);
      },
      async (page) => {
        await editing(page, "numberline");
        const points = page.locator('[data-region="numberline-point"] circle');
        const count = await points.count();
        if (count === 0) return;
        const box = await points.nth(Math.floor(random() * count)).boundingBox();
        const to = await onLine(page, Math.floor(random() * 11) - 5);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down();
        for (let n = 1; n <= 5; n++) await page.mouse.move(box.x + box.width / 2 + ((to.x - box.x - box.width / 2) * n) / 5, to.y);
        await page.mouse.up();
      },
      async (page) => {
        await editing(page, "numberline");
        await page.locator('[data-region="numberline-mode-interval"]').click({ timeout: 2000 });
        const [from, to] = [await onLine(page, Math.floor(random() * 9) - 5), await onLine(page, pick([2, 4, 6.5]))];
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        for (let n = 1; n <= 5; n++) await page.mouse.move(from.x + ((to.x - from.x) * n) / 5, from.y);
        await page.mouse.up();
      },
      async (page) => {
        await editing(page, "numberline");
        if (await page.locator('[data-region="numberline-label"]').isVisible()) {
          await page.locator('[data-region="numberline-label"]').click({ timeout: 2000 });
          await page.keyboard.press("End");
          await page.keyboard.type(pick([" a", " edge", "é"]), { delay: 15 });
        } else if (await page.locator('[data-region="numberline-open"]').isVisible()) {
          await page.locator('[data-region="numberline-open"]').click({ timeout: 2000 });
        }
      },
      async (page) => {
        await editing(page, "numberline");
        if (random() < 0.5 && (await page.locator('[data-region="numberline-delete"]').isVisible()))
          await page.locator('[data-region="numberline-delete"]').click({ timeout: 2000 });
      },
    ];
    const boardDone = await storm((page) => pick(boardActs)(page));
    console.log(tally(boardDone));
    for (const page of pages) await page.keyboard.press("Escape").catch(() => undefined);
    // What each tab shows: the steps in order with their marks, the points and the intervals said.
    const shownBoard = (page) =>
      page.evaluate(() => ({
        steps: [...document.querySelectorAll('[data-region="steps"] [data-region="step"]')].map(
          (one) => `${one.dataset.step}:${one.querySelector('[data-region="step-mark"]')?.dataset.mark}`,
        ),
        points: [...document.querySelectorAll('[data-region="numberline-point"]')].map((one) => one.dataset.item).sort(),
        said: [...document.querySelectorAll('[data-region="numberline-caption"]')].map((one) => one.textContent).sort(),
      }));
    const live = (all) => Object.entries(all ?? {}).filter(([, one]) => one && one.gone !== true);
    const fromFile = (file) => {
      const steps = live(shapeIn(file, "steps")?.props?.steps)
        .sort(([x, one], [y, other]) => (one.index < other.index ? -1 : one.index > other.index ? 1 : x < y ? -1 : 1))
        .map(([id]) => id);
      return { steps, points: live(shapeIn(file, "numberline")?.props?.points).map(([id]) => id).sort() };
    };
    check(
      await until(
        a,
        async () => {
          const [tabs, file] = [await agree(shownBoard), await boardFile()];
          const held = fromFile(file);
          return (
            file !== undefined &&
            tabs.same &&
            JSON.stringify(tabs.first.steps.map((one) => one.split(":")[0])) === JSON.stringify(held.steps) &&
            JSON.stringify(tabs.first.points) === JSON.stringify(held.points)
          );
        },
        20_000,
      ),
      "every tab and the server end on the same steps, marks and points",
      `${(await shownBoard(a)).steps.length} steps, ${(await shownBoard(a)).points.length} points`,
    );
    {
      const tabs = await agree(shownBoard);
      if (!tabs.same) for (const [n, all] of tabs.all.entries()) console.log(`  ${NAMES[n]}: ${JSON.stringify(all).slice(0, 400)}`);
      console.log(`  marks: ${tabs.first.steps.map((one) => one.split(":")[1]).join(" ")}; the line says: ${tabs.first.said.join(" | ")}`);
    }
    const board = await boardFile();
    if (board === undefined || process.env.DEBUG) console.log("file:", await stored(BOARD));
    const steps = live(shapeIn(board, "steps")?.props?.steps);
    const points = live(shapeIn(board, "numberline")?.props?.points);
    const intervals = live(shapeIn(board, "numberline")?.props?.intervals);
    check(
      board !== undefined &&
        steps.every(([, one]) => typeof one.index === "string" && typeof one.text === "string" && typeof one.why?.text === "string") &&
        points.every(([, one]) => typeof one.x === "number" && typeof one.open === "boolean" && typeof one.text === "string") &&
        intervals.every(([, one]) => (one.from === null || typeof one.from === "number") && (one.to === null || typeof one.to === "number")),
      "and it is a board: every step, point and interval reads",
      `${steps.length} steps, ${points.length} points, ${intervals.length} intervals`,
    );
  }

  // Each different error once, so one noisy one cannot hide the rest behind it.
  const distinct = [...new Map(errors.map((one) => [one.replace(/^[A-Z]: /, ""), one])).values()];
  check(errors.length === 0, "no page errors", distinct.slice(0, 5).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
