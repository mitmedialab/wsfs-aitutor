/**
 * A file is written whole from outside its document, as an upload, a program or
 * the tutor does, while classmates have it open and type.
 *
 *   up        five writes, a few seconds apart, with two people typing
 *   stopped   the documents' host is stopped, two writes land, and it is started
 *             20 s later
 *   killed    five times over: the host is killed 0 to 800 ms after a write, and
 *             started again
 *             ... and each time every line typed, and what every write says, is in
 *             the file and on both screens once, in the stored document, and there
 *             after a reload
 *   waiting   the host is stopped, a write lands, and one page is typed in for a
 *             minute, a word every ten seconds, and left alone for another. Its
 *             saves and its questions to the backend are counted: it saves nothing
 *             twice, and asks less and less often. Its toolbar says "Saved, not
 *             live" for as long as nothing is typed
 *   blocked   one page can't reach the host, though the others can: it shows each
 *             of five writes within some seconds
 *   reader    the same, for somebody who may only read the file
 *
 *   DEV_ID=<id> node e2e/browser/outside-writes.mjs
 *   ONLY=blocked node e2e/browser/outside-writes.mjs
 *
 * It stops containers, those of the stack that DEV_ID names. `FAULT=<name>` puts
 * a fault in the page's own code as it is served (`FAULTS`), to see that `waiting`,
 * `blocked` and `reader` find it.
 */
import { spawn } from "node:child_process";
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { classmates, container, docker, screen, storedDocument, typeOn, wait, wrongWith } from "./people.mjs";

const HOST = container("hocuspocus");
const start = (round) => `# round ${round}\n# ada starts\n\n# ben starts\n`;
/** What a write does to the file: a line of its own changes, and another is new. */
const change = (round) => (text) => text.replace(`# round ${round - 1}\n`, `# round ${round}\n# written ${round}\n`);

/** In `room-store.ts`, as Vite serves it. */
const FAULTS = {
  "saves-again": ["answer.draft === true && typed.since !== this.#proof", "answer.draft === true"],
  "never-waits-longer": ["Math.min(QUIET_MS * 2 ** times, LONGEST_ASK_MS)", "QUIET_MS"],
  "asks-once": ["this.#asks += 1;\n\t\t\tvoid this.room.catchUp();", "this.#asks += 1;"],
  "reader-never-looks": ["if (this.#missing === undefined && !this.#isToAsk || this.room.isClosing) {", "if (this.#missing === undefined && !this.#isToAsk || this.room.isClosing || this.room.rooms.readonly) {"],
  /** In `saved.ts`. */
  "catching-up-first": ["if (isLate(facts.cutOffSince)", "if (!facts.isCaughtUp) return CATCHING_UP;\n\tif (isLate(facts.cutOffSince)"],
};
const planted = new Set();
const plant = async (context) => {
  if (!process.env.FAULT) return;
  const [from, to] = FAULTS[process.env.FAULT];
  await context.route(/\/src\/lib\/workspace\/(room-store|saved)\.ts/, async (route) => {
    const answer = await route.fetch();
    const code = await answer.text();
    if (code.split(from).length === 2) planted.add(new URL(route.request().url()).pathname);
    await route.fulfill({ response: answer, body: code.replace(from, to) });
  });
};

const open = async (browser, name) => {
  const all = await classmates(browser, `outside-${name}`, ["ada", "ben"], { prepare: plant });
  const { people: [ada, ben], stored } = all;
  await ada.page.locator('[data-region="file"] .monaco-editor').first().click();
  await ada.page.keyboard.press("Control+A");
  await ada.page.keyboard.insertText(start(0));
  if (!(await until(ben.page, async () => (await screen(ben.page)) === start(0) && (await stored()) === start(0), 20_000)))
    throw new Error(`the file never said how it starts: ${JSON.stringify(await stored())}`);
  // Each has a place of their own to type in.
  await ada.page.keyboard.press("Control+Home");
  for (let down = 0; down < 2; down++) await ada.page.keyboard.press("ArrowDown");
  await ben.page.locator('[data-region="file"] .monaco-editor').first().click();
  await ben.page.keyboard.press("Control+End");
  await wait(2500);
  return all;
};

/** Keep each thing that the file's toolbar says from here on, with the time, in `window.__said`. */
const noteToolbar = (page) =>
  page.evaluate(() => {
    const said = (window.__said = []);
    const note = () => {
      const now = document.querySelector('[data-region="file-toolbar"] [data-sync]')?.dataset.sync;
      if (said.at(-1)?.what !== now) said.push({ t: Date.now(), what: now });
    };
    note();
    new MutationObserver(note).observe(document.querySelector('[data-region="file-toolbar"]'), { subtree: true, childList: true, attributes: true, characterData: true });
  });

/** What is wrong with a text after `rounds` writes, with what each has typed. */
const wrongAfter = (text, people, rounds) => {
  const written = [`# round ${rounds}`, ...Array.from({ length: rounds }, (_, n) => `# written ${n + 1}`)];
  const lines = text.split("\n");
  const wrong = written.filter((row) => lines.filter((line) => line === row).length !== 1).map((row) => `${row} is there ${lines.filter((line) => line === row).length} times`);
  return [...wrong, wrongWith(text, people, written)].filter(Boolean).join("; ");
};

/** Two people type while `writes` is done, which answers how many it made. */
const whileTheyType = (writes) => async (browser, name) => {
  const { people, entry, stored, write } = await open(browser, name);
  const [ada] = people;
  let isOver = false;
  const typing = people.map((person) => typeOn(person, () => isOver));
  let rounds;
  try {
    await wait(4000);
    rounds = await writes(write);
    await wait(6000);
  } finally {
    isOver = true;
    await Promise.all(typing);
  }
  const stopped = Date.now();
  const isRight = await until(ada.page, async () => wrongAfter(await stored(), people, rounds) === "", 90_000);
  const wrong = wrongAfter(await stored(), people, rounds);
  check(wrong === "", `${rounds} writes and all ${people.map(({ rows }) => rows.length).join(" + ")} lines typed are in the file, once`, isRight ? `${((Date.now() - stopped) / 1000).toFixed(1)} s after the last key` : `${wrong}; the file: ${JSON.stringify(await stored())}`);
  const areSame = async () => {
    const file = await stored();
    const { text, waiting } = storedDocument(entry);
    return text === file && waiting === 0 && (await Promise.all(people.map(({ page }) => screen(page)))).every((shown) => shown === file);
  };
  const isSame = await until(ada.page, areSame, 60_000);
  check(isSame, "both screens and the stored document say what the file does", isSame ? "" : JSON.stringify([await stored(), storedDocument(entry), ...(await Promise.all(people.map(({ page }) => screen(page))))]));
  for (const person of people) await person.reopen();
  await wait(4000);
  check(await areSame(), "and so after a reload");
  check(wrongAfter(await stored(), people, rounds) === "", "with everything still there once", wrongAfter(await stored(), people, rounds));
};

const scenarios = {
  up: whileTheyType(async (write) => {
    for (let round = 1; round <= 5; round++) {
      await write(change(round));
      await wait(2000 + Math.random() * 2000);
    }
    return 5;
  }),
  stopped: whileTheyType(async (write) => {
    docker("stop", HOST);
    await wait(3000);
    await write(change(1));
    await wait(5000);
    await write(change(2));
    await wait(20_000);
    docker("start", HOST);
    return 2;
  }),
  killed: whileTheyType(async (write) => {
    const delays = [0, 60, 150, 350, 800];
    for (const [n, delay] of delays.entries()) {
      await write(change(n + 1));
      await wait(delay);
      const killing = spawn("docker", ["kill", HOST], { stdio: "ignore" });
      await new Promise((resolve) => killing.on("exit", resolve));
      await wait(3000);
      docker("start", HOST);
      await wait(6000);
    }
    return delays.length;
  }),

  waiting: async (browser, name) => {
    const { people, stored, write } = await open(browser, name);
    const [ada, ben] = people;
    // The other page would have everybody's words from the backend, and save them.
    await ben.page.close();
    [ada.rows, ben.rows] = [[], []];
    // As over a slow network: answered in 15 ms, no toolbar would ever be seen catching up.
    await ada.page.route(/\/documents\/[^/?]+$/, async (route) => {
      await wait(1500);
      await route.fallback();
    });
    const asked = [];
    ada.page.on("request", (request) => {
      const [, what] = request.url().match(/\/workspaces\/[^/]+\/(transactions|documents\/[^/?]+)$/) ?? [];
      if (what === undefined) return;
      const body = what === "transactions" ? JSON.parse(request.postData() ?? "{}") : { op: "ask" };
      asked.push({ at: Date.now(), op: body.op, text: body.content });
    });
    await noteToolbar(ada.page);
    docker("stop", HOST);
    await wait(3000);
    await write(change(1));
    const began = Date.now();
    // Typing: a word every ten seconds.
    for (let n = 0; n < 6; n++) {
      const row = `# ada${n} says so`;
      ada.rows.push(row);
      await ada.page.keyboard.type(`${row}\n`, { delay: 40 });
      await wait(9000);
    }
    const alone = Date.now();
    await wait(began + 120_000 - alone);
    const ended = Date.now();
    const said = await ada.page.evaluate(() => window.__said);
    docker("start", HOST);

    const saves = asked.filter(({ op, at }) => op === "save" && at >= began && at <= ended);
    const again = saves.filter(({ text }, n) => n > 0 && text === saves[n - 1].text);
    const gapsOf = (list) => list.slice(1).map(({ at }, n) => (at - list[n].at) / 1000);
    const questions = asked.filter(({ op, at }) => op === "ask" && at >= alone && at <= ended);
    const gaps = gapsOf(questions);
    console.log(`        ${saves.length} saves in two minutes for 6 words, ${again.length} of a text just saved, at ${saves.map(({ at }) => ((at - began) / 1000).toFixed(0)).join(", ")} s`);
    console.log(`        ${asked.filter(({ op, at }) => op === "ask" && at >= began && at <= ended).length} questions for the document, ${questions.length} of them in the last ${((ended - alone) / 1000).toFixed(0)} s, ${gaps.map((gap) => gap.toFixed(0)).join(", ")} s apart`);
    check(saves.length >= 6 && saves.length <= 14 && again.length === 0, "each word is saved, and nothing twice", `${saves.length} saves, ${again.length} again`);
    check(questions.length >= 1 && questions.length <= 9 && Math.max(...gaps, 0) >= 8, "it asks less and less often", `${gaps.map((gap) => gap.toFixed(1))}`);
    const during = [said.findLast(({ t }) => t <= alone), ...said.filter(({ t }) => t > alone && t <= ended)];
    check(during.length === 1 && during[0].what === "saved-not-live", 'left alone, the toolbar says "Saved, not live" and nothing else', JSON.stringify(during.map(({ what }) => what)));
    const typed = said.filter(({ t }) => t > began + 6000 && t <= alone).map(({ what }) => what);
    check(typed.every((what) => ["saved-not-live", "saving"].includes(what)), 'as she typed, that or "Saving"', JSON.stringify(typed));
    const isRight = await until(ada.page, async () => {
      const file = await stored();
      return wrongAfter(file, people, 1) === "" && (await screen(ada.page)) === file;
    }, 60_000);
    check(isRight, "with the host back, the file and the screen have the write and every word, once", isRight ? `${((Date.now() - ended) / 1000).toFixed(1)} s after` : `${wrongAfter(await stored(), people, 1)}; ${JSON.stringify([await stored(), await screen(ada.page)])}`);
  },

  blocked: (browser, name) => cutFromHost(browser, name),
  reader: (browser, name) => cutFromHost(browser, name, { mayOnlyRead: true }),
};

/** Ben's page can't reach the host and ada's can, while the file is written five times. */
const cutFromHost = async (browser, name, { mayOnlyRead = false } = {}) => {
  const { people, stored, write } = await open(browser, name);
  const [ada, ben] = people;
  if (mayOnlyRead) {
    docker("exec", container("db"), "psql", "-U", "postgres", "-d", "postgres", "-c", `UPDATE workspaces SET force_readonly_for_others = true WHERE id = '${ada.workspace}'`);
    await ben.reopen();
    await wait(3000);
    await ben.page.locator('[data-region="file"] .monaco-editor').first().click();
    await ben.page.keyboard.type("x");
    await wait(500);
    check((await screen(ben.page)) === (await screen(ada.page)), "he can't type in it");
    ben.rows = [];
  }
  const asked = [];
  ben.page.on("request", (request) => /\/documents\/[^/?]+$/.test(request.url()) && asked.push(Date.now()));
  await noteToolbar(ben.page);
  const cutAt = Date.now();
  ben.network.service("closed");
  const isCutOff = () => ben.page.locator('[data-region="sync-state"][data-sync="saved-not-live"]').isVisible();
  const saysSo = await until(ben.page, isCutOff, 15_000);
  const said = (await ben.page.evaluate(() => window.__said)).map(({ t, what }) => `${what} at ${((t - cutAt) / 1000).toFixed(1)} s`).join(", ");
  check(saysSo, "ben's page says that it isn't connected", `${said}; it tried again ${ben.network.refused.map((at) => ((at - cutAt) / 1000).toFixed(1)).join(", ")} s after`);
  const took = { ada: [], ben: [] };
  for (let round = 1; round <= 5; round++) {
    // The first of them right after ben typed.
    if (round % 2 === 1 && !mayOnlyRead) {
      ben.rows = [...(ben.rows ?? []), `# ben${ben.rows?.length ?? 0} says so`];
      await ben.page.keyboard.type(`${ben.rows.at(-1)}\n`, { delay: 40 });
    }
    // The page asks once, as soon as it hears of the write. The host is held up for a second, or which of them is first would be luck.
    docker("pause", HOST);
    const at = Date.now();
    try {
      await write(change(round));
      await wait(1000);
    } finally {
      docker("unpause", HOST);
    }
    await Promise.all(
      people.map(async (person) => {
        const isThere = await until(person.page, async () => (await screen(person.page)).includes(`# written ${round}\n`), 60_000);
        took[person.name].push(isThere ? (Date.now() - at) / 1000 : Infinity);
      }),
    );
    await wait(1000 + Math.random() * 3000);
  }
  check(await until(ben.page, isCutOff, 10_000), "and still does after the writes", `it asked for the document ${asked.length} times`);
  console.log(`        on the screen after: ada, who is connected, ${took.ada.map((s) => s.toFixed(1)).join(", ")} s; ben, who isn't, ${took.ben.map((s) => s.toFixed(1)).join(", ")} s`);
  check(Math.max(...took.ben) < 20, "the page that can't reach the host shows every write within some seconds", `the slowest ${Math.max(...took.ben).toFixed(1)} s`);
  ada.rows = [];
  const isRight = async () => {
    const file = await stored();
    return wrongAfter(file, people, 5) === "" && (await screen(ada.page)) === file && (await screen(ben.page)) === file;
  };
  check(await until(ada.page, isRight, 60_000), "the file and both screens have every write and word, once", wrongAfter(await stored(), people, 5));
  ben.network.service("");
  await wait(20_000);
  check(await isRight(), "and so once that page is connected again", wrongAfter(await stored(), people, 5));
};

for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(scenarios)) {
  console.log(`\n${name}`);
  if (process.env.DEV_ID === undefined) throw new Error("say which stack's host to stop: DEV_ID=<id>");
  const browser = await launch();
  try {
    await scenarios[name](browser, name);
  } catch (reason) {
    check(false, `${name} ran to its end`, String(reason).split("\n")[0]);
  } finally {
    await browser.close();
    docker("start", HOST);
  }
}
// Or it would seem that the check can't fail.
if (process.env.FAULT) check(planted.size === 1, `the fault was in ${[...planted]}`);
process.exit(finish());
