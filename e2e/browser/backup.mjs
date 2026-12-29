/**
 * The database is put back to an earlier dump, as `backend/cli/restore.sh` does,
 * while two people have files open and type, and THE DOCUMENTS' HOST GOES ON
 * RUNNING, with what it knows of the later one: which `restore.sh` never lets
 * happen. Nothing that is on a screen goes, all of it comes to be in the files,
 * once, and no file is stuck: what is typed after gets there too.
 *
 *   notes.txt     both type in it before the dump, after it, and all through
 *   later.txt     there at the dump, and opened by nobody until after it
 *   written.txt   written whole from outside after the dump, with ben typing in it
 *
 *   DEV_ID=<id> node e2e/browser/backup.mjs
 *
 * The stack gets its own database back at the end. While this runs nothing else
 * may use the stack: whatever that saved would be gone with the earlier one.
 */
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { backendIsBack, classmates, container, docker, editorInFront, show, storedDocument, textInFront, wait } from "./people.mjs";

if (!process.env.DEV_ID) throw new Error("say which stack: DEV_ID=<id>, never the one without a name");
const [HOST, BACKEND, DB] = ["hocuspocus", "backend", "db"].map(container);
const say = (value) => JSON.stringify(value);
const admin = (sql) => docker("exec", DB, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "template1", "-Atc", sql).trim();
/** `name` becomes the database that the stack uses, which is called `kept` from then on. Nobody may be connected in between. */
const swap = (name, kept) => {
  admin("ALTER DATABASE postgres ALLOW_CONNECTIONS false");
  admin("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = 'postgres'");
  for (let tries = 1; ; tries++)
    try {
      admin(`ALTER DATABASE postgres RENAME TO ${kept}`);
      break;
    } catch (reason) {
      if (tries === 20) throw reason;
    }
  admin(`ALTER DATABASE ${name} RENAME TO postgres`);
  admin("ALTER DATABASE postgres ALLOW_CONNECTIONS true");
};

const typeLines = async (person, count) => {
  for (let n = 0; n < count; n++) {
    const row = `${person.name} ${person.rows.length} says so`;
    person.rows.push(row);
    await person.page.keyboard.type(`${row}\n`, { delay: 50 });
    await wait(Math.random() * 500);
  }
};
const missing = (text, rows) => rows.filter((row) => text.split("\n").filter((line) => line === row).length !== 1);
const goTo = async (page, name, isAtEnd = true) => {
  await show(page, name);
  await wait(1200);
  await editorInFront(page).click();
  await page.keyboard.press(isAtEnd ? "Control+End" : "Control+Home");
};

const browser = await launch();
let isSwapped = false;
try {
  const { people, create } = await classmates(browser, "backup", ["ada", "ben"], { height: 2600 });
  const [ada, ben] = people;
  const [notes, later, written] = [await create("notes.txt", "top\nada starts\n\nben starts\n"), await create("later.txt", "l\n"), await create("written.txt", "w\n")];
  ada.rows = [];
  ben.rows = [];
  await goTo(ada.page, "notes.txt", false);
  for (let down = 0; down < 2; down++) await ada.page.keyboard.press("ArrowDown");
  await goTo(ben.page, "notes.txt");
  await Promise.all([typeLines(ada, 4), typeLines(ben, 4)]);
  await wait(4000);
  const before = [...ada.rows, ...ben.rows].length;

  docker("exec", DB, "sh", "-c", "dropdb -U postgres --if-exists earlier && pg_dump -Fc -U postgres postgres -f /tmp/earlier.dump && createdb -U postgres -T template0 earlier && pg_restore -U postgres -d earlier /tmp/earlier.dump && rm /tmp/earlier.dump");
  console.log(`        dumped after ${before} lines`);

  await Promise.all([typeLines(ada, 5), typeLines(ben, 5)]);
  const elsewhere = [];
  await goTo(ben.page, "later.txt");
  await ben.page.keyboard.type("only after the dump\n", { delay: 40 });
  await wait(3500);
  await goTo(ben.page, "written.txt");
  await ben.page.keyboard.type("typed after the dump\n", { delay: 40 });
  await wait(2500);
  await written.write((text) => `from outside\n${text}`);
  await wait(3000);
  elsewhere.push([later, "l\nonly after the dump\n", "later.txt"], [written, "from outside\nw\ntyped after the dump\n", "written.txt"]);
  for (const [file, text, name] of elsewhere) if ((await file.stored()) !== text) throw new Error(`${name} never said it: ${say(await file.stored())}`);
  // Ada types all through.
  let isOver = false;
  const typing = (async () => {
    while (!isOver) await typeLines(ada, 1);
  })();
  await wait(4000);
  const startedAt = docker("inspect", "-f", "{{.State.StartedAt}}", HOST);
  docker("stop", BACKEND);
  swap("earlier", "present");
  isSwapped = true;
  docker("start", BACKEND);
  await backendIsBack();
  const back = Date.now();
  await wait(15_000);
  isOver = true;
  await typing;
  check(docker("inspect", "-f", "{{.State.StartedAt}}", HOST) === startedAt, "the host was there all the time");

  await goTo(ben.page, "notes.txt");
  const isIn = async () => {
    const file = await notes.stored();
    return missing(file, [...ada.rows, ...ben.rows]).length === 0 && (await textInFront(ada.page)) === file && (await textInFront(ben.page)) === file;
  };
  const isAll = await until(ada.page, isIn, 90_000);
  const file = await notes.stored();
  check(missing(file, [...ada.rows, ...ben.rows]).length === 0, `all ${ada.rows.length + ben.rows.length} lines are in the file, once, ${before} of them from before the dump`, `${isAll ? `${((Date.now() - back) / 1000).toFixed(0)} s after the backend was back` : ""} ${missing(file, [...ada.rows, ...ben.rows]).slice(0, 5).join(", ")}`);
  for (const { page, name } of people) check((await textInFront(page)) === file, `${name}'s screen says what the file does`);
  for (const [one, text, name] of elsewhere) {
    const said = await until(ben.page, async () => (await one.stored()) === text, 60_000);
    check(said, `${name}, open on ben's page, says again what it did`, say(await one.stored()));
  }

  await goTo(ada.page, "notes.txt");
  await goTo(ben.page, "notes.txt", false);
  await Promise.all([typeLines(ada, 3), typeLines(ben, 3)]);
  check(await until(ada.page, isIn, 40_000), "and what both type now gets there too", missing(await notes.stored(), [...ada.rows, ...ben.rows]).slice(0, 5).join(", "));
  await goTo(ben.page, "later.txt");
  await ben.page.keyboard.type("and on\n", { delay: 40 });
  check(await until(ben.page, async () => (await later.stored()) === "l\nonly after the dump\nand on\n", 40_000), "in the other file as well", say(await later.stored()));
  await wait(6000);
  for (const [one, name] of [[notes, "notes.txt"], [later, "later.txt"], [written, "written.txt"]]) {
    const { text, waiting } = storedDocument(one.entry);
    check(waiting === 0 && text === (await one.stored()), `${name}: the stored document says what the file does, and nothing waits`, `${waiting} waiting; ${say([text, await one.stored()]).slice(0, 300)}`);
  }
} catch (reason) {
  check(false, "it ran to its end", String(reason?.stack ?? reason).split("\n").slice(0, 3).join(" ").slice(0, 400));
} finally {
  await browser.close();
  if (isSwapped) {
    docker("stop", BACKEND);
    docker("stop", HOST);
    swap("present", "earlier");
    docker("start", BACKEND);
    docker("start", HOST);
    await backendIsBack();
  }
  docker("start", BACKEND);
  admin("DROP DATABASE IF EXISTS earlier");
}
process.exit(finish());
