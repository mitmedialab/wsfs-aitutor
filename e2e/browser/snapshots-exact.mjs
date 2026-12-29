/**
 * A save, and a run's snapshot, are what their author's screen said at that
 * moment, letter for letter -- with three people typing in one file at random
 * places and paces, each losing the documents' host, the backend or both for
 * some seconds now and then, and running the file now and then.
 *
 * Each page keeps every text its editor drew and every update of its document,
 * with the time. A transaction's id says to the millisecond when it was made.
 * So for each save, and for each run's snapshot (rebuilt by the server, as the
 * tutor would be shown it), it is known what was on the screen then. A save is:
 *
 *   drawn     what the editor showed at that moment
 *   between   what the document said at that moment, and the editor drew in the
 *             next FRAME_MS: a change that arrived and was not painted yet
 *   passing   what the document said at that moment, though the next change came
 *             before a frame was painted
 *   wrong     none of these. The first of them is printed, with the difference
 *
 * And at the end every word anybody typed is in the file and on every screen,
 * once. Everybody's words are of letters of their own (`encode`), so a word
 * that somebody typed into the middle of is still known for that word.
 *
 *   node e2e/browser/snapshots-exact.mjs
 *   SEED=2 SECONDS=180 node e2e/browser/snapshots-exact.mjs
 *
 * PEOPLE=2 leaves one out. RUNS=1 lets only the first of them run the file, and
 * RUNS=0 nobody: each page that does has a kernel in memory. Expects a development
 * build (`window.__record`), and enrolls its own people.
 */
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { Y, classmates, screen } from "./people.mjs";

const SECONDS = Number(process.env.SECONDS ?? 180);
const SEED = Number(process.env.SEED ?? 1);
const RUNS = Number(process.env.RUNS ?? 3);
/** How long a change may take to be drawn, with this machine as busy as it is. */
const FRAME_MS = 250;
const ROWS = 36;

/** Numbers that are the same every time for a seed (mulberry32). */
const randomly = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** The nth word of somebody: a capital, then the number in eight letters that are theirs alone. */
const ALPHABETS = { ada: "abcdefgh", ben: "ijklmnop", cyd: "qrstuvwx" };
const encode = (name, n) => name[0].toUpperCase() + [...n.toString(8)].map((digit) => ALPHABETS[name][digit]).join("");
const lettersOf = (name, text) => [...text].filter((letter) => letter === name[0].toUpperCase() || ALPHABETS[name].includes(letter)).join("");
const wordsOf = (name, text) => lettersOf(name, text).split(name[0].toUpperCase()).slice(1).map((rest) => name[0].toUpperCase() + rest);

/** What is wrong with a text as far as the words typed go. */
const wrongWith = (text, people) =>
  people
    .flatMap(({ name, words }) => {
      const got = wordsOf(name, text);
      const missing = words.filter((word) => !got.includes(word));
      const twice = [...new Set(got.filter((word, n) => got.indexOf(word) !== n))];
      const strange = got.filter((word) => !words.includes(word));
      return missing.length + twice.length + strange.length === 0
        ? []
        : [`${name}: ${got.length} of ${words.length}; missing ${missing.slice(0, 5)}; twice ${twice.slice(0, 5)}; nobody typed ${strange.slice(0, 5)}`];
    })
    .join(" | ");

const mintedAt = (id) => parseInt(id.replaceAll("-", "").slice(0, 12), 16);
const difference = (got, expected) => {
  let at = 0;
  while (at < got.length && got[at] === expected[at]) at++;
  let end = 0;
  while (end < got.length - at && end < expected.length - at && got.at(-1 - end) === expected.at(-1 - end)) end++;
  return `at ${at}: stored ${JSON.stringify(got.slice(at, got.length - end).slice(0, 160))}, on screen ${JSON.stringify(expected.slice(at, expected.length - end).slice(0, 160))}`;
};

const browser = await launch();
let code = 1;
let everybody = [];
try {
  const { people, ask, entry, stored } = await classmates(browser, `exact${SEED}`, ["ada", "ben", "cyd"].slice(0, Number(process.env.PEOPLE ?? 3)), { isRecorded: true });
  const [ada] = people;
  everybody = people;
  // All in one string, so that the file runs whatever is typed in it, and the editor suggests nothing.
  const start = ['"""', ...Array.from({ length: ROWS }, () => "- "), '"""'].join("\n");
  await ada.page.locator('[data-region="file"] .monaco-editor').first().click();
  await ada.page.keyboard.press("Control+A");
  await ada.page.keyboard.insertText(start);
  // Whatever quotes the editor closed by itself after the caret.
  await ada.page.keyboard.press("Shift+End");
  if ((await screen(ada.page)) !== start) await ada.page.keyboard.press("Delete");
  for (const { page } of people)
    if (!(await until(page, async () => (await screen(page)) === start, 20_000))) throw new Error(`the file never said how it starts: ${JSON.stringify(await screen(page))}`);
  for (const { page, name } of people.slice(0, RUNS)) {
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await page.locator('[data-region="execution"]:not([data-ok="running"])').first().waitFor({ state: "attached", timeout: 240_000 });
    console.log(`        ${name}'s kernel is up`);
  }

  // How the file came to say that is no part of it.
  for (const { page } of people) await page.evaluate(() => window.__shown.splice(0, window.__shown.length - 1));
  const end = Date.now() + SECONDS * 1000;
  const wait = (page, ms) => page.waitForTimeout(ms);
  const act = async (person, n) => {
    const { page, name } = person;
    const random = randomly(SEED * 1000 + n);
    const upTo = (most) => Math.floor(random() * most);
    person.words = [];
    person.clicks = 0;
    const editor = page.locator('[data-region="file"] .monaco-editor').first();
    await editor.click();
    while (Date.now() < end) {
      // Somewhere else: a line at random, and then its start or its end, or the start of a word.
      if (random() < 0.7) {
        await page.keyboard.press("Control+Home");
        for (let down = 1 + upTo(ROWS); down > 0; down--) await page.keyboard.press("ArrowDown");
        await page.keyboard.press("End");
        for (let back = upTo(4); back > 0; back--) await page.keyboard.press("Control+ArrowLeft");
      }
      const delay = [15, 60, 140, 300][upTo(4)];
      for (let more = 1 + upTo(5); more > 0; more--) {
        const word = encode(name, person.words.length);
        person.words.push(word);
        await page.keyboard.type(`${word} `, { delay });
      }
      const what = random();
      if (what < 0.45) await wait(page, 700 + upTo(1500));
      else if (what < 0.6 && n < RUNS) {
        person.clicks += 1;
        await page.getByRole("button", { name: "Run", exact: true }).click({ timeout: 10_000 }).catch(() => undefined);
        await editor.click();
      } else await wait(page, upTo(300));
    }
  };
  /** What is taken from somebody for a while, over and over. */
  const cut = async ({ network, page, name }, n) => {
    const random = randomly(SEED * 1000 + 500 + n);
    let cuts = 0;
    while (Date.now() < end - 8000) {
      await wait(page, 4000 + random() * 14_000);
      const what = random();
      if (what < 0.7) network.service("closed");
      if (what > 0.4) network.backend(true);
      cuts += 1;
      await wait(page, 500 + random() * 6000);
      network.backend(false);
      if (what < 0.7) network.service("");
    }
    return `${name} was cut off ${cuts} times`;
  };
  const [, ...cuts] = await Promise.all([Promise.all(people.map(act)), ...people.map(cut)]);
  console.log(`        ${cuts.join(", ")}; ${people.map(({ name, words, clicks }) => `${name} typed ${words.length} words and ran it ${clicks} times`).join(", ")}`);

  const stopped = Date.now();
  const isIn = await until(ada.page, async () => {
    const text = await stored();
    if (wrongWith(text, people) !== "") return false;
    for (const { page } of people) if ((await screen(page)) !== text) return false;
    return true;
  }, 90_000);
  const file = await stored();
  check(wrongWith(file, people) === "", "every word is in the file, once", wrongWith(file, people));
  for (const { page, name } of people) {
    const shown = await screen(page);
    check(wrongWith(shown, people) === "", `and on ${name}'s screen`, wrongWith(shown, people));
    check(shown === file, "which says what the file does, letter for letter", shown === file ? "" : difference(file, shown));
  }
  if (isIn) console.log(`        all the same ${((Date.now() - stopped) / 1000).toFixed(1)} s after the last key`);
  await wait(ada.page, 4000);

  // ── What was kept, against what was shown ────────────────────────────────
  const total = {};
  let firstWrong;
  for (const person of people) {
    const { page, name, sent } = person;
    const { shown, updates } = await page.evaluate((entry) => ({ shown: window.__shown, updates: window.__updates[entry] }), entry);
    const doc = new Y.Doc();
    const said = [{ t: 0, text: "" }];
    for (const one of updates) {
      Y.applyUpdate(doc, Buffer.from(one.update, "base64"));
      said.push({ t: one.t, text: doc.getText("content").toString() });
    }
    check(said.at(-1).text === file, `${name}'s record of the document ends at what the file says`);
    const saidAll = new Set(said.map(({ text }) => text));
    const never = shown.filter(({ text }) => !saidAll.has(text));
    check(never.length === 0, `${name}'s editor drew nothing that the document didn't say (${shown.length} drawn, ${said.length} said)`, never.length ? `${never.length}; ${JSON.stringify(never[0].text.slice(0, 200))}` : "");

    /** All that a list said during [from, to], with what it said as that began. */
    const during = (list, from, to) => {
      const last = list.findLast(({ t }) => t < from);
      return [...(last ? [last] : []), ...list.filter(({ t }) => t >= from && t <= to)].map(({ text }) => text);
    };
    const judge = (kind, id, text) => {
      const at = mintedAt(id);
      const isSaid = during(said, at, at).includes(text);
      const how = during(shown, at, at).includes(text) ? "drawn" : isSaid && during(shown, at, at + FRAME_MS).includes(text) ? "between" : isSaid ? "passing" : "wrong";
      const key = `${kind} ${how}`;
      total[key] = (total[key] ?? 0) + 1;
      if (how !== "wrong") return;
      const near = during(said, at - 3000, at + 3000).includes(text);
      firstWrong ??= `${name}'s ${kind} ${id}, ${near ? "said within 3 s of it" : saidAll.has(text) ? "said at another time" : "never said"}; ${difference(text, during(shown, at, at)[0] ?? "")}`;
    };
    for (const [id, request] of sent) {
      if (request.op === "save" && request.id === entry) {
        const kept = await ask(`entries/${entry}/content?content=${id}`, undefined, person).catch((reason) => ({ reason }));
        if (kept.reason) {
          total["save not kept"] = (total["save not kept"] ?? 0) + 1;
          firstWrong ??= `${name}'s save ${id} is not at the server: ${kept.reason.message}`;
        } else judge("save", id, kept.content);
      } else if (request.op === "snapshot") {
        const { entries } = await ask(`snapshots/${id}`, undefined, person);
        const rebuilt = await ask("reconstruction", { snapshot: id, entries: entries.filter((one) => one.entry === entry).map((one) => ({ ...one, id: one.entry })) }, person);
        const text = rebuilt.entries[0]?.content?.content;
        if (text === undefined) {
          total["snapshot not kept"] = (total["snapshot not kept"] ?? 0) + 1;
          firstWrong ??= `${name}'s snapshot ${id} names no text: ${JSON.stringify(rebuilt).slice(0, 200)}`;
        } else judge("snapshot", id, text);
      }
    }
  }
  console.log(`        ${JSON.stringify(total)}`);
  const { versions, more } = await ask(`entries/${entry}/history?limit=100`);
  const origins = {};
  for (const { origin } of versions) origins[origin] = (origins[origin] ?? 0) + 1;
  console.log(`        the ${more ? "last" : "only"} ${versions.length} versions in History, by where they came from: ${JSON.stringify(origins)}`);
  const count = (which) => Object.entries(total).reduce((sum, [key, n]) => sum + (which.test(key) ? n : 0), 0);
  check(count(/^save/) > 20 && count(/wrong|not kept/) === 0, `each of ${count(/^save/)} saves and ${count(/^snapshot/)} snapshots of runs is what its author's screen said`, firstWrong);
  check(people.every(({ errors }) => errors.length === 0), "no page errors", people.flatMap(({ errors }) => errors).slice(0, 3).join(" | "));
} catch (reason) {
  // What each page was at: a page that is slow, one that crashed and one that shows an error all end in the same timeout.
  for (const { page, name, errors } of everybody) {
    const shown = page.evaluate(() => `${document.querySelectorAll('[data-region="file"] .monaco-editor').length} editors; in front of the first: ${[...document.querySelectorAll('[data-region="file"] .monaco-editor')].slice(0, 1).map((one) => { const { x, y, width, height } = one.getBoundingClientRect(); const over = document.elementFromPoint(x + width / 2, y + height / 2); return `${Math.round(width)} by ${Math.round(height)}, ${over?.tagName}.${over?.className}`; })}; ${document.body.innerText.replace(/\s+/g, " ").slice(0, 300)}`);
    const silent = new Promise((resolve) => setTimeout(resolve, 10_000, "no answer in 10 s"));
    console.log(`        ${name}'s page: ${await Promise.race([shown, silent]).catch(String)}${errors.length ? `; errors: ${errors.slice(0, 3).join(" | ")}` : ""}`);
  }
  check(false, "it ran to its end", String(reason?.stack ?? reason).split("\n").slice(0, 25).join(" "));
} finally {
  await browser.close();
  code = finish();
}
process.exit(code);
