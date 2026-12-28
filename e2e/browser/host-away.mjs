/**
 * Two people type in one file while the documents' host, the backend or both
 * stop, for everybody: the containers themselves are restarted. Afterwards
 * every line either typed is in the file and on both screens exactly once, in
 * the order it was typed, the stored document says what the file does, and so
 * it is after both reload.
 *
 *   host      the host is restarted
 *   gone      the host is stopped for 40 s
 *   backend   the backend is restarted, and the host stores the document after
 *   both      both are stopped; the backend is back first, the host 15 s later
 *   offline   one person has no network at all for 30 s; the other types on
 *
 *   DEV_ID=<id> node e2e/browser/host-away.mjs
 *   ONLY=host,backend DEV_ID=<id> node e2e/browser/host-away.mjs
 *
 * IT STOPS CONTAINERS, those of the stack that DEV_ID names. What is cut for
 * one browser alone is `service-away.mjs`'s.
 */
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { backendIsBack, classmates, container, docker, screen, storedDocument, typeOn, wait } from "./people.mjs";

if (process.env.DEV_ID === undefined) throw new Error("say which stack's containers to stop: DEV_ID=<id> (empty for the one with no id)");
const HOST = container("hocuspocus");
const SERVER = container("backend");

/** Each does its part while both type, and resolves once what it took away is back. */
const outages = {
  host: async () => void docker("restart", HOST),
  gone: async () => {
    docker("stop", HOST);
    await wait(40_000);
    docker("start", HOST);
  },
  backend: async () => {
    docker("restart", SERVER);
    await backendIsBack();
  },
  both: async () => {
    docker("stop", HOST, SERVER);
    await wait(10_000);
    docker("start", SERVER);
    await backendIsBack();
    await wait(15_000);
    docker("start", HOST);
  },
  offline: async ([ada]) => {
    await ada.context.setOffline(true);
    ada.network.service("closed");
    ada.network.backend(true);
    await wait(30_000);
    await ada.context.setOffline(false);
    ada.network.backend(false);
    ada.network.service("");
  },
};

/** What is wrong with a text, as far as each person's lines go: nothing, if each is there once and in order. */
const wrongWith = (text, people) => {
  const all = (text ?? "").split("\n");
  const wrong = people.flatMap(({ name, rows }) => {
    const got = all.filter((row) => row.startsWith(`# ${name}`) && !row.endsWith("starts"));
    if (JSON.stringify(got) === JSON.stringify(rows)) return [];
    const missing = rows.filter((row) => !got.includes(row));
    const twice = rows.filter((row) => got.filter((one) => one === row).length > 1);
    return [`${name}: ${got.length} of ${rows.length} lines; missing ${JSON.stringify(missing.slice(0, 5))}, twice ${JSON.stringify(twice.slice(0, 5))}`];
  });
  const known = new Set(["", ...people.flatMap(({ name, rows }) => [`# ${name} starts`, ...rows])]);
  const strange = all.filter((row) => !known.has(row));
  return [...wrong, ...(strange.length ? [`lines nobody typed: ${JSON.stringify(strange.slice(0, 5))}`] : [])].join("; ");
};

const play = async (name) => {
  console.log(`\n${name}`);
  const browser = await launch();
  try {
    const { people, entry, stored } = await classmates(browser, `away-${name}`, ["ada", "ben"]);
    const [ada, ben] = people;
    // Each has a place of their own to type in.
    const start = "# ada starts\n\n# ben starts\n";
    await ada.page.locator('[data-region="file"] .monaco-editor').first().click();
    await ada.page.keyboard.press("Control+A");
    await ada.page.keyboard.insertText(start);
    if (!(await until(ben.page, async () => (await screen(ben.page)) === start && (await stored()) === start, 20_000)))
      throw new Error(`the file never said how it starts: ${JSON.stringify(await stored())}`);
    await ada.page.keyboard.press("Control+Home");
    await ada.page.keyboard.press("ArrowDown");
    await ben.page.locator('[data-region="file"] .monaco-editor').first().click();
    await ben.page.keyboard.press("Control+End");

    let isOver = false;
    const typing = people.map((person) => typeOn(person, () => isOver));
    await wait(6000);
    const during = (what) => people.forEach((person) => (person.during = what));
    during("away");
    const began = Date.now();
    const before = people.map(({ rows }) => rows.length);
    try {
      await outages[name](people);
      console.log(`        away for ${((Date.now() - began) / 1000).toFixed(1)} s, in which they began ${people.map(({ rows }, n) => rows.length - before[n]).join(" and ")} lines`);
      await wait(6000);
    } finally {
      isOver = true;
      await Promise.all(typing);
    }

    during("after");
    const stopped = Date.now();
    const isIn = await until(ada.page, async () => wrongWith(await stored(), people) === "", 90_000);
    check(isIn, `every line is in the file, once (${people.map(({ rows }) => rows.length).join(" + ")})`, isIn ? `${((Date.now() - stopped) / 1000).toFixed(1)} s after the last key` : wrongWith(await stored(), people));
    for (const { page, name } of people) {
      await until(page, async () => wrongWith(await screen(page), people) === "", 30_000);
      const shown = wrongWith(await screen(page), people);
      check(shown === "", `and on ${name}'s screen`, shown);
    }
    const isStored = await until(ada.page, async () => {
      const { text, waiting } = storedDocument(entry);
      return text === (await stored()) && waiting === 0;
    }, 60_000);
    const document = storedDocument(entry);
    check(isStored, "the host has stored a document that says the same", isStored ? "" : `${document.waiting} updates waiting; ${wrongWith(document.text, people)}`);
    const texts = [await stored(), await screen(ada.page), await screen(ben.page)];
    check(new Set(texts).size === 1, "the file and both pages say the same, letter for letter");
    during("reloading");
    await Promise.all(people.map(({ reopen }) => reopen()));
    await wait(5000);
    for (const { page, name } of people) {
      const shown = wrongWith(await screen(page), people);
      check(shown === "", `after a reload, on ${name}'s screen`, shown);
    }
    const last = wrongWith(await stored(), people);
    check(last === "", "and in the file", last);
    // A request that is cut off, by an outage or by the page's going, is what this check does to them.
    const errors = people.flatMap(({ errors }) => errors);
    const isCutOff = (error) => /, (away|reloading): Failed to fetch/.test(error);
    if (errors.some(isCutOff)) console.log(`        ${errors.filter(isCutOff).length} requests cut off, that nobody caught`);
    check(errors.every(isCutOff), "no other page errors", errors.filter((error) => !isCutOff(error)).slice(0, 3).join(" | "));
  } catch (reason) {
    check(false, `${name} ran to its end`, String(reason).split("\n")[0]);
  } finally {
    await browser.close();
    // Whatever happened, the stack is as it was.
    docker("start", SERVER, HOST);
    await backendIsBack();
  }
};

for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(outages)) await play(name);
process.exit(finish());
