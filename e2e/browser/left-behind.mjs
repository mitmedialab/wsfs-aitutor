/**
 * What a page that is gone left on its computer, and whether the next visit in the
 * same browser finds all of it. The next visit doesn't open the file.
 *
 *   set-back  the backend is put back to a backup in which the file is at a version
 *             that ada's page never heard of, and a second after it is back her page
 *             goes. What she typed since the backup, and what ben did and only her
 *             page still showed, is in the file, once. If it goes as soon as the
 *             backend answers (`set-back-at-once`) it hasn't heard of the backup, and
 *             leaves no note: then it is once she opens the file in the same browser
 *   two-tabs  one tab is cut off, and its saves wait. A second tab of hers sends
 *             them. The first types on, behind saves that are gone from the disk, and
 *             crashes. Each save that ever waited is stored, and says what she had
 *             typed by then
 *   both-tabs neither tab's saves are taken, and both hear what becomes of the
 *             file. The second sends what waited as it opened. They type by turns and
 *             are both closed: whatever a save is made of is on the computer with it,
 *             and the next visit sends them all
 *
 *   DEV_ID=<id> node e2e/browser/left-behind.mjs
 *   ONLY=two-tabs node e2e/browser/left-behind.mjs
 *
 * `set-back` stops containers and puts a backup back: nothing else may use the
 * stack meanwhile (`backups.mjs`). `FAULT=behind` takes a guard out of the page's own
 * code as it is served, and `two-tabs` should then fail.
 */
import { launch } from "./agent.mjs";
import { dump, putBack, tidyUp } from "./backups.mjs";
import { check, finish, until } from "./collab.mjs";
import { backendIsBack, classmates, container, docker, editorInFront, show, textInFront, visit, wait } from "./people.mjs";

const [HOST, BACKEND] = ["hocuspocus", "backend"].map(container);
const say = (value) => JSON.stringify(value);
const query = (sql) => docker("exec", container("db"), "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql).trim();

const FAULTS = {
  // A save is written down without what it is made of that another tab has let go of.
  behind: ["wsfs/indexed.ts", "for (const digest of missing)", "for (const digest of missing.filter((one) => one === entry.content))"],
};
let planted = 0;
const plant = async (context) => {
  if (!process.env.FAULT) return;
  const [file, from, to] = FAULTS[process.env.FAULT];
  await context.route((url) => url.pathname === `/src/lib/${file}`, async (route) => {
    const answer = await route.fetch();
    const code = await answer.text();
    if (code.split(from).length === 2) planted += 1;
    await route.fulfill({ response: answer, body: code.replace(from, to) });
  });
};

/** A line at the end. It ends in a period, after which Enter accepts no suggestion of the editor's. */
const adds = async (page, line) => {
  await editorInFront(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(`${line}\n`, { delay: 40 });
};
/** By the id that each save was sent under: those in the file, and those kept beside it. */
const savesAtTheServer = (entry) =>
  query(`SELECT id FROM wsfs_text_content WHERE entry_id = '${entry}' UNION SELECT transaction FROM wsfs_refused_text_content WHERE entry_id = '${entry}'`).split("\n");
/** The saves of a file that wait in this browser, from whichever tab, and which of the bytes that each is made of aren't there (`lacks`). */
const waiting = (page, entry) =>
  page.evaluate(
    (entry) =>
      new Promise((resolve, reject) => {
        const opening = indexedDB.open("wsfs");
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const reading = opening.result.transaction(["queued", "bytes"]);
          const digests = reading.objectStore("bytes").getAllKeys();
          const rows = reading.objectStore("queued").getAll();
          rows.onsuccess = () => {
            opening.result.close();
            const stored = new Set(digests.result);
            resolve(
              rows.result
                .filter((row) => row.entry.request.id === entry)
                .map(({ workspace, entry: { request, content, basis = [] } }) => ({
                  transaction: request.transaction,
                  isDifference: basis.length > 0,
                  lacks: [...basis, content].filter((digest) => digest !== undefined && !stored.has(`${workspace}:${digest}`)),
                })),
            );
          };
        };
      }),
    entry,
  );

const setBack = (goesAfter, isHeardOf = true) => async (browser) => {
  const { people, create } = await classmates(browser, "set-back", ["ada", "ben"], { height: 1200, prepare: plant });
  const [ada, ben] = people;
  const address = ada.page.url();
  const notes = await create("notes.txt", "top\n");
  await wait(1500);
  // What the file is at from here on her page doesn't hear, until the next visit.
  await ada.page.close();
  await show(ben.page, "notes.txt");
  await wait(1500);
  await adds(ben.page, "one.");
  if (!(await until(ben.page, async () => (await notes.stored()) === "top\none.\n", 20_000))) throw new Error("ben's first line never got to the file");
  await wait(3000);
  dump();
  await adds(ben.page, "two.");
  if (!(await until(ben.page, async () => (await notes.stored()) === "top\none.\ntwo.\n", 20_000))) throw new Error("ben's second line never got to the file");
  await wait(3000);
  await ben.context.close();
  const page = await visit(ada, address);
  await show(page, "notes.txt");
  await wait(2000);
  await adds(page, "mine.");
  const all = "top\none.\ntwo.\nmine.\n";
  if (!(await until(page, async () => (await notes.stored()) === all, 20_000))) throw new Error("her line never got to the file");
  await wait(4000);

  docker("stop", HOST);
  docker("stop", BACKEND);
  putBack();
  docker("start", BACKEND);
  docker("start", HOST);
  await backendIsBack();
  await wait(goesAfter);
  const shown = await textInFront(page);
  // Away from here, so that the page can do what it does as it goes.
  await page.goto("about:blank");
  await page.close();
  console.log(`        her page said ${say(shown)} as it went; the file says ${say(await notes.stored())} then`);
  await visit(ada, address);
  const again = ada.context.pages().at(-1);
  if (!isHeardOf) {
    await wait(15_000);
    console.log(`        and once she has visited again: ${say(await notes.stored())}`);
    await show(again, "notes.txt");
  }
  const isIn = await until(again, async () => (await notes.stored()) === all, 40_000);
  check(isIn, `once she has visited again${isHeardOf ? "" : ", and opened it"}, the file says what her page did, once`, say(await notes.stored()));
};

const scenarios = {
  "set-back": setBack(1000),
  "set-back-at-once": setBack(0, false),

  "two-tabs": async (browser) => {
    const { people, create } = await classmates(browser, "two-tabs", ["ada"], { height: 3200, prepare: plant });
    const [ada] = people;
    const address = ada.page.url();
    // Long enough for a save to be kept as its difference from the one before it.
    const top = Array.from({ length: 100 }, (_, n) => `line ${n} was there before.\n`).join("");
    const notes = await create("notes.txt", top);
    const first = ada.page;
    await show(first, "notes.txt");
    await wait(2000);
    await adds(first, "zero.");
    if (!(await until(first, async () => (await notes.stored()) === `${top}zero.\n`, 20_000))) throw new Error("the first line never got to the file");
    await wait(3000);

    // The documents' host is out of reach of both tabs, and the backend of the first alone.
    ada.network.service("closed");
    await first.route(/\/backend\//, (route) => route.abort("connectionfailed"));
    // The stream that the first tab has open already would tell it what the second sends.
    docker("restart", BACKEND);
    await backendIsBack();
    const ever = new Map();
    const note = async (page) => {
      const rows = await waiting(page, notes.entry);
      for (const row of rows) ever.set(row.transaction, row);
      return rows;
    };
    for (const line of ["one.", "two.", "three."]) {
      await adds(first, line);
      await wait(2500);
      await note(first);
    }
    const before = await note(first);
    if (before.length < 2 || !before.some(({ isDifference }) => isDifference)) throw new Error(`nothing is shown by this run: ${before.length} saves wait, ${say(before)}`);
    const second = await visit(ada, address);
    const isSent = await until(second, async () => (await notes.stored()) === `${top}zero.\none.\ntwo.\nthree.\n`, 30_000);
    check(isSent, "the second tab sends what waits in the first", say([(await notes.stored()).slice(top.length), await note(second)]));
    await wait(2000);
    for (const line of ["four.", "five."]) {
      await adds(first, line);
      await wait(2500);
      await note(first);
    }
    const left = await note(second);
    console.log(`        saves that waited: ${say(before)}, and then ${say(left)}`);
    const shown = await textInFront(first);
    const crash = await ada.context.newCDPSession(first);
    await Promise.race([crash.send("Page.crash").catch(() => undefined), wait(3000)]);
    await second.close().catch(() => undefined);
    await wait(1000);
    const third = await visit(ada, address);
    const all = `${top}zero.\none.\ntwo.\nthree.\nfour.\nfive.\n`;
    check(shown === all, "the first tab showed all that was typed in it", say(shown.slice(top.length)));
    const isIn = await until(third, async () => (await notes.stored()) === all, 40_000);
    check(isIn, "the first tab crashed, and with the next visit the file says all of it", say((await notes.stored()).slice(top.length)));
    await wait(3000);
    check((await waiting(third, notes.entry)).length === 0, "nothing waits any more", say(await waiting(third, notes.entry)));
    const lost = [...ever.keys()].filter((id) => !savesAtTheServer(notes.entry).includes(id));
    check(lost.length === 0, `each of the ${ever.size} saves that ever waited is stored`, say(lost));
  },

  "both-tabs": async (browser) => {
    const { people, create } = await classmates(browser, "both-tabs", ["ada"], { height: 3200, prepare: plant });
    const [ada] = people;
    const address = ada.page.url();
    const top = Array.from({ length: 100 }, (_, n) => `line ${n} was there before.\n`).join("");
    const notes = await create("notes.txt", top);
    const first = ada.page;
    await show(first, "notes.txt");
    await wait(2000);
    await adds(first, "zero.");
    if (!(await until(first, async () => (await notes.stored()) === `${top}zero.\n`, 20_000))) throw new Error("the first line never got to the file");
    await wait(3000);

    // The server takes no save of this tab's, and goes on telling it what happens to its files.
    const isTooBusy = (route) => route.fulfill({ status: 503, body: "" });
    const takesNone = (page) => page.route(/\/(transactions|initialize)$/, isTooBusy);
    ada.network.service("closed");
    await takesNone(first);
    const ever = new Map();
    const lacking = [];
    const note = async (page) => {
      const rows = await waiting(page, notes.entry);
      for (const row of rows) {
        ever.set(row.transaction, row);
        if (row.lacks.length > 0) lacking.push(row);
      }
      return rows;
    };
    for (const line of ["one.", "two.", "three."]) {
      await adds(first, line);
      await wait(2500);
      await note(first);
    }
    const before = await note(first);
    if (before.length < 2 || !before.some(({ isDifference }) => isDifference)) throw new Error(`nothing is shown by this run: ${before.length} saves wait, ${say(before)}`);
    const second = await visit(ada, address);
    const isSent = await until(second, async () => (await notes.stored()) === `${top}zero.\none.\ntwo.\nthree.\n`, 30_000);
    check(isSent, "the second tab sends what waits in the first", say([(await notes.stored()).slice(top.length), await note(second)]));
    await takesNone(second);
    await wait(2000);
    await show(second, "notes.txt");
    await wait(2000);
    // By turns, each behind saves that the other has let go of.
    for (const [page, line] of [[first, "four."], [second, "five."], [first, "six."], [second, "seven."]]) {
      await page.bringToFront();
      await adds(page, line);
      await wait(2500);
      await note(first);
    }
    const left = await note(second);
    console.log(`        saves that waited: ${say(before)}, and then ${say(left)}`);
    if (left.length < 2) throw new Error(`nothing is shown by this run: ${left.length} saves wait as both tabs close`);
    check(lacking.length === 0, "all that a waiting save is made of is on the computer with it", say(lacking));
    const lines = ["zero.", "one.", "two.", "three.", "four.", "five.", "six.", "seven."];
    await first.close();
    await second.close();
    await wait(1000);
    const third = await visit(ada, address);
    const lacks = async () => {
      const said = (await notes.stored()).split("\n");
      return lines.filter((line) => said.filter((one) => one === line).length !== 1);
    };
    check(await until(third, async () => (await lacks()).length === 0, 40_000), "both tabs closed, and with the next visit the file has each line once", say([await lacks(), (await notes.stored()).slice(top.length)]));
    await wait(3000);
    check((await waiting(third, notes.entry)).length === 0, "nothing waits any more", say(await waiting(third, notes.entry)));
    const lost = [...ever.keys()].filter((id) => !savesAtTheServer(notes.entry).includes(id));
    check(lost.length === 0, `each of the ${ever.size} saves that ever waited is stored`, say(lost));
  },
};

try {
  for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(scenarios)) {
    console.log(`\n${name}`);
    const browser = await launch();
    try {
      await scenarios[name](browser);
      if (process.env.FAULT) console.log(`        the fault was in ${planted} pages' code`);
    } catch (reason) {
      check(false, `${name} ran to its end`, String(reason?.stack ?? reason).split("\n").slice(0, 4).join(" ").slice(0, 600));
    } finally {
      await browser.close().catch(() => undefined);
    }
  }
} finally {
  tidyUp();
  await backendIsBack();
}
process.exit(finish());
