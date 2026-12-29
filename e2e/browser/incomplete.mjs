/**
 * A backup is put back that lacks what a student typed since, and what she typed
 * AFTER that comes from her outbox: characters that rest on characters which the
 * backend lacks. She doesn't open the files again. The documents of such files are
 * incomplete, and no version is made of them.
 *
 *   notes.txt   the host's `/health` counts it (`incomplete`), and says `owed` after
 *               five minutes. A classmate types in it meanwhile. Then she opens it
 *               again in the same browser, which has the characters: it is whole,
 *               and what both typed is in the file once
 *   gone.txt    the same, but she never opens it again. She deletes it, and the
 *               host stops counting it
 *
 *   DEV_ID=<id> node e2e/browser/incomplete.mjs
 *
 * The host and the backend are stopped as the backup is put back, as
 * `backend/cli/restore.sh` does. Takes about eight minutes, and nothing else may
 * use the stack meanwhile (`backups.mjs`).
 */
import { APP, launch } from "./agent.mjs";
import { dump, putBack, tidyUp } from "./backups.mjs";
import { check, finish, until } from "./collab.mjs";
import { treeShown } from "./lib.mjs";
import { backendIsBack, classmates, container, docker, editorInFront, health, healthUntil, show, storedDocument, textInFront, wait } from "./people.mjs";

const [HOST, BACKEND] = ["hocuspocus", "backend"].map(container);
/** As `owedMs` in `hocuspocus/src/documents.ts`. */
const OWED_AFTER_S = 300;
const FILES = ["notes.txt", "gone.txt"];
const say = (value) => JSON.stringify(value);

const typeAt = async (page, key, text) => {
  await editorInFront(page).click();
  await page.keyboard.press(key);
  await page.keyboard.type(text, { delay: 40 });
};

const browser = await launch();
try {
  const { people, ask, create } = await classmates(browser, "incomplete", ["ada", "ben"], { height: 1200 });
  const [ada, ben] = people;
  const files = {};
  for (const name of FILES) files[name] = await create(name, "top\n");
  /** Ada types a line at the end of both. It ends in a period, after which Enter accepts no suggestion of the editor's. */
  const adds = async (line) => {
    for (const name of FILES) {
      await show(ada.page, name);
      await wait(1200);
      await typeAt(ada.page, "Control+End", `${line}\n`);
    }
  };
  const allSay = (text) =>
    until(ada.page, async () => {
      for (const { entry, stored } of Object.values(files)) if ((await stored()) !== text || storedDocument(entry).text !== text) return false;
      return true;
    }, 30_000);

  await adds("before the dump.");
  if (!(await allSay("top\nbefore the dump.\n"))) throw new Error("the first line never got to both files");
  dump();
  await adds("lost with the backup.");
  if (!(await allSay("top\nbefore the dump.\nlost with the backup.\n"))) throw new Error("the second line never got to both files");
  // So that her page has heard that it is stored, and sends no more than what comes after it.
  await wait(3000);
  const known = new Set(ada.sent.keys());
  ada.network.service("closed");
  ada.network.backend(true);
  await adds("only in her outbox.");
  await wait(3000);
  const address = ada.page.url();
  await ada.page.goto("about:blank");
  await ada.page.close();
  const waits = [...ada.sent].filter(([id, one]) => one.op === "save" && !known.has(id));
  for (const [name, { entry }] of Object.entries(files)) if (!waits.some(([, one]) => one.id === entry)) throw new Error(`she never tried to save the third line of ${name}`);

  docker("stop", HOST);
  docker("stop", BACKEND);
  putBack();
  docker("start", BACKEND);
  await backendIsBack();
  docker("start", HOST);
  const before = await healthUntil(({ ok }) => ok, 60_000);
  if (before.incomplete === undefined) throw new Error(`this host doesn't count what is incomplete: ${say(before)}`);
  check(before.ok && before.incomplete === 0, "with the backup put back, and nobody there yet, nothing is incomplete", say(before));
  for (const [name, { stored }] of Object.entries(files)) check((await stored()) === "top\nbefore the dump.\n", `the backup lacks what was typed in ${name} since`, say(await stored()));

  // The next visit in the same browser sends the outbox. She opens neither file.
  ada.network.service("");
  ada.network.backend(false);
  const page = (ada.page = await ada.context.newPage());
  page.on("request", (request) => /\/workspaces\/[^/]+\/initialize$/.test(request.url()) && (ada.authorization = request.headers().authorization ?? ada.authorization));
  await page.goto(address, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await treeShown(page);
  const counted = await healthUntil(({ incomplete }) => incomplete === FILES.length, 60_000);
  check(counted.incomplete === FILES.length, "once her outbox is sent the host counts both files as incomplete", `after ${counted.after.toFixed(1)} s: ${say(counted)}`);
  check(counted.ok, "and is well, for now");
  for (const [name, { stored }] of Object.entries(files)) check(!(await stored()).includes("outbox"), `${name}: what she sent is no version of the file`, say(await stored()));

  await show(ben.page, "notes.txt");
  await wait(2000);
  await typeAt(ben.page, "Control+Home", "ben was here.\n");
  await wait(5000);
  const { versions } = await ask(`entries/${files["notes.txt"].entry}/history?limit=20`, undefined, ben);
  check(versions.some(({ saved_by }) => saved_by === ben.email), "what a classmate types in it meanwhile is in its History", say(versions.map(({ saved_by, origin, standing }) => [saved_by, origin, standing])));

  const owed = await healthUntil(({ why }) => why === "owed", (OWED_AFTER_S + 40 - counted.oldestIncompleteSeconds) * 1000);
  check(owed.status === 503 && owed.why === "owed" && owed.oldestIncompleteSeconds >= OWED_AFTER_S && owed.incomplete === FILES.length, `after ${OWED_AFTER_S} s it says 503, owed`, say(owed));

  await show(page, "notes.txt");
  const healed = await healthUntil(({ incomplete }) => incomplete === 1, 60_000);
  check(healed.incomplete === 1, "she opens notes.txt again in the same browser, and it is whole", `after ${healed.after.toFixed(1)} s: ${say(healed)}`);
  const all = "ben was here.\ntop\nbefore the dump.\nlost with the backup.\nonly in her outbox.\n";
  const { stored, entry } = files["notes.txt"];
  const isIn = await until(page, async () => (await stored()) === all && (await textInFront(page)) === all && (await textInFront(ben.page)) === all, 40_000);
  check(isIn, "the file and both screens have what both typed, once", say([await stored(), await textInFront(page), await textInFront(ben.page)]));
  const said = await health();
  check(said.why === "owed" && said.incomplete === 1, "the other file is still owed", say(said));

  await page.getByRole("treeitem", { name: "gone.txt", exact: true }).click({ button: "right" });
  await page.getByRole("button", { name: "Delete", exact: true }).click({ timeout: 10_000 });
  // Two of the host's lists of what waits, which are 30 s apart.
  const well = await healthUntil(({ ok, incomplete }) => ok && incomplete === 0, 120_000);
  check(well.status === 200 && well.ok && well.incomplete === 0, "she deletes it, and the host is well and counts nothing", `after ${well.after.toFixed(1)} s: ${say(well)}`);
  const { entries } = await ask("initialize", { outbox: [] });
  check(!entries.some((one) => one.name === "gone.txt" && one.deleted_version == null), "it is deleted", say(entries.filter((one) => one.name === "gone.txt")));

  await typeAt(page, "Control+End", "and on.\n");
  check(await until(page, async () => (await stored()) === `${all}and on.\n` && (await textInFront(ben.page)) === `${all}and on.\n`, 30_000), "and what she types in notes.txt then gets there", say(await stored()));
  await wait(6000);
  const document = storedDocument(entry);
  check(document.text === `${all}and on.\n` && document.waiting === 0, "its stored document says so too, and nothing waits", say(document));
} catch (reason) {
  check(false, "it ran to its end", String(reason?.stack ?? reason).split("\n").slice(0, 4).join(" ").slice(0, 600));
} finally {
  await browser.close();
  tidyUp();
  await backendIsBack();
}
process.exit(finish());
