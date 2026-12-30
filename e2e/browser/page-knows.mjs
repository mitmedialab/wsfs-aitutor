/**
 * What a page takes a file to be at, where it could take it to be at something
 * else: what it shows, saves, names in a snapshot and says in its toolbar.
 *
 *   late      ada's page was there before anybody opened a file. Ben opens it and
 *             types, and then ada does, and types as soon as she can: with a quick
 *             network (`late`), with one on which the document comes after 3 s
 *             (`late-slow`), and with none until later (`late-offline`: the editor is
 *             locked until the server is back, then opens by itself). Nothing that
 *             was on her screen goes, and all of it is in the file
 *   program   a program run on ada's page writes a file that is closed there while
 *             her saves wait (`program`), or are turned away (`program-busy`), and
 *             she opens it before the write is through; also typing in it
 *             (`program-typed`), with Stop pressed meanwhile (`program-stopped`) or as the
 *             write is first turned away (`program-stopped-early`),
 *             with only the text waiting and not the emptying
 *             that comes before it (`program-whole`), and with nothing in the way
 *             (`program-free`). Both screens and the file agree in the end, it is
 *             the whole write or none of it, and "Synced" is said only of a text
 *             that the server had by then
 *             A C++ program writes two files and is stopped as the first waits, and she
 *             types in the second (`cpp-stopped`): neither is written
 *   unreadable  the backend can't say what a file says that a program adds to: the
 *             program is told so, the file stays, and nothing else in the folder is any
 *             harder to import. A program that waits for a busy server ends at Stop
 *   stale     a program reads a file that is closed, ben saves it, and the program
 *             writes it: that is refused, and what it wrote is in History. With the
 *             file open on ada's page (`stale-open`) it has both lines
 *   idioms    a program cuts a file off after a shorter text, and puts one file in
 *             another's place (`os.replace`)
 *   log       a program holds a file open while ben saves it, reads it once more and
 *             then writes: closed on ada's page that is refused, and open there the
 *             file has both lines
 *   no-kernel  two programs run, which is all that a page has kernels for. Ada presses
 *             Run in a third file and types on, and one of the two ends: what runs is
 *             what was there as she pressed, and what the run's snapshot names
 *   snapshot  such a write waits, a classmate's typing becomes the file, and ada
 *             runs something: the snapshot names what her screen says
 *   refused   a save is turned away once, and is refused as it is sent again: the
 *             toolbar says that it isn't saved, and never that it is
 *   rescue    ben's typing reaches ada through the documents' host alone, and then he
 *             and the host are gone. Her page saves it, and History says that it was
 *             saved from the shared document, by her. What she types says typing
 *   moment    a file is written whole within 150 ms of a classmate's save, 60 times:
 *             no version of hers after a write lacks what was written
 *   solo      one person types and runs: History has their name and "run", also if
 *             their saves take 1.5 s longer than the documents' host (`solo-slow`).
 *             With the host stopped and a write waiting, it has what they typed,
 *             "kept beside the file" (`solo-beside`)
 *   together  two people type for three minutes, as people do: how many saves
 *             become versions, how many are kept beside, and what History says
 *
 *   DEV_ID=<id> node e2e/browser/page-knows.mjs
 *   ONLY=late,late-slow node e2e/browser/page-knows.mjs
 *
 * `FAULT=<name>` puts a fault in the page's own code as it is served (`FAULTS`).
 */
import { launch } from "./agent.mjs";
import { check, finish, openHistory, until } from "./collab.mjs";
import { classmates, container, docker, editorInFront, noteWhatIsTold, show, storedDocument, textInFront, wait } from "./people.mjs";

const HOST = container("hocuspocus");
const query = (sql) => docker("exec", container("db"), "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql).trim();
const say = (value) => JSON.stringify(value);

const FAULTS = {
  // The page doesn't hear that the file has a document. Harmless where the server's answer comes before the first key, so `ONLY=late-slow`.
  late: ["wsfs/confirmed.ts", "document: document ?? null", "document: entry.document ?? null"],
  // A document begins at what the page shows, and not at the version it is named after.
  program: ["workspace/rooms.ts", "this.workspace.cachedAt(entry, document)", "this.workspace.readCached(this.path(entry))"],
  // A snapshot names the last that was sent of a file, and not what its editor shows.
  snapshot: ["wsfs/snapshots.ts", "versionsOnScreen.get(metadata.id) ?? shown(metadata.id)?.version ?? null", "queue.newest(metadata.id) ?? shown(metadata.id)?.version ?? null"],
  refused: ["workspace/saved.ts", "if (facts.refusal !== undefined) return describeRefusal(facts.refusal.why);", "if (facts.refusal !== undefined) return SYNCED;"],
  // To hear of a version is to have it.
  moment: ["workspace/room-store.ts", "this.#missing = isOwn || version === this.#proof ? undefined : version;", "this.#proof = version;\n\t\t\tthis.#missing = undefined;"],
  // Whoever saves is said to have typed it.
  rescue: ["workspace/room-store.ts", "? \"rescue\" : origin", "? origin : origin"],
  // A request that was turned away is tried again, though its program was stopped since.
  stopped: ["wsfs/mutations.ts", "isWanted: () => !isWithdrawn(request.transaction)", "isWanted: () => true"],
  // What a program puts in a file's place was made from what the file says by then, and not from what the program last read of it.
  stale: ["kernels/python/worker/emscripten-fs.ts", "(isDiscarding ? lastKnown.get(node) : undefined) ?? said", "said"],
  // What runs is the text that is there once a kernel is.
  "no-kernel": ["workspace/Runner.svelte", "path: sharedText().file.path,\n\t\t\t\ton,", "path: sharedText().file.path,\n\t\t\t\tcode: sharedText().source,\n\t\t\t\ton,"],
  // What a program writes was made from what the file says by then, and not from what it read as it opened it.
  log: ["wsfs/adapters/kernel.ts", "now && isTheSame(now.contents, read)", "now"],
  // A C++ program's files are written one after another, though it was stopped.
  cpp: ["kernels/cpp/CppKernel.ts", "if (wasStopped()) say(", "if (false) say("],
  // A file that can't be read is begun anew by a program that may make one.
  unreadable: ["kernels/python/worker/emscripten-fs.ts", "if (!result.ok && result.status === NOT_FOUND && isMaking)", "if (!result.ok && isMaking)"],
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

/** Ada and whoever else, each with `main.py` open, and what stands in the way of a page's transactions. */
const enter = async (browser, name, names, height = 1400) => {
  const all = await classmates(browser, `knows-${name}`, names, { prepare: plant, height });
  for (const person of all.people) {
    person.way = { of: () => false, does: "" };
    const waiting = [];
    await person.context.route(/\/workspaces\/[^/]+\/transactions$/, async (route) => {
      const { way } = person;
      if (!way.of(JSON.parse(route.request().postData() ?? "{}"))) return route.fallback();
      if (way.does === "busy") return route.fulfill({ status: 503, body: "" });
      if (way.does === "slow") await wait(1500);
      if (way.does === "hold") await new Promise((resolve) => waiting.push(resolve));
      await route.fallback().catch(() => undefined);
    });
    person.letGo = () => {
      person.way = { of: () => false, does: "" };
      for (const go of waiting.splice(0)) go();
    };
  }
  return all;
};
const label = (page) => page.locator('[data-region="file"]:visible [data-sync]').first().getAttribute("data-sync");
const typeAtEnd = async (page, text, delay = 40) => {
  await editorInFront(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text, { delay });
};
const run = async (page) => {
  await page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
  await page.locator('[data-region="file"]:visible [data-region="execution"]:not([data-ok="running"])').first().waitFor({ state: "attached", timeout: 240_000 });
};
/** Every text that the file was ever at, by whom, and what was kept beside it, with when the server had each. */
const keptOf = async ({ ask, people }, entry) => {
  const rows = (table, more) =>
    query(`SELECT id, extract(epoch from timestamp) * 1000, coalesce(origin, ''), coalesce(user_id::text, ''), ${more} FROM ${table} WHERE entry_id = '${entry}' ORDER BY timestamp`)
      .split("\n")
      .filter(Boolean)
      .map((row) => row.split("|"));
  const texts = [];
  for (const [id, at, origin, by, position] of rows("wsfs_text_content", "position"))
    texts.push({ id, at: Number(at), origin, by, position: Number(position), text: (await ask(`entries/${entry}/content?content=${id}`)).content ?? "" });
  const beside = rows("wsfs_refused_text_content", "transaction").map(([, at, origin, by, id]) => ({ id, at: Number(at), origin, by }));
  return { versions: texts.sort((x, y) => x.position - y.position), beside, people };
};
const areSame = async (people, stored) => {
  const file = await stored();
  for (const { page } of people) if ((await textInFront(page)) !== file) return false;
  return true;
};
const allSaid = async (people, stored) => say([await stored(), ...(await Promise.all(people.map(({ page }) => textInFront(page))))]);

const late = (how) => async (browser, name) => {
  const all = await enter(browser, name, ["ada", "ben"]);
  const [ada, ben] = all.people;
  const { stored, entry } = await all.create("notes.txt", "a\n");
  await ada.page.getByRole("treeitem", { name: "notes.txt", exact: true }).waitFor({ timeout: 20_000 });
  await wait(2000);
  await show(ben.page, "notes.txt");
  await wait(1000);
  await typeAtEnd(ben.page, "ben was first\n");
  if (!(await until(ben.page, async () => (await stored()) === "a\nben was first\n", 20_000))) throw new Error(`ben's typing never got to the file: ${say(await stored())}`);
  await wait(2500);
  if (how === "slow")
    await ada.page.route(/\/documents\/[^/?]+$/, async (route) => {
      await wait(3000);
      await route.fallback();
    });
  if (how === "offline") {
    ada.network.backend(true);
    ada.network.service("closed");
    await wait(1000);
  }
  await noteWhatIsTold(ada.page);
  await ada.page.getByRole("treeitem", { name: "notes.txt", exact: true }).click();
  // From the first moment, whether it is taken yet or not. A letter each, so that it can be told what was.
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  /** What she was told of this file: `main.py` is in front until it is. */
  const toldOfIt = async () => (await ada.page.evaluate(() => window.__told)).filter(({ text }) => text === "" || text.startsWith("a"));
  const onlyHers = (text) => [...(text.split("\n").slice(1).join("\n").replace("ben was first", "") ?? "")].filter((letter) => letters.includes(letter)).join("");
  const isThere = await editorInFront(ada.page).waitFor({ timeout: 15_000 }).then(() => true, () => false);
  if (!isThere) throw new Error("no editor for ada");
  await until(ada.page, async () => (await textInFront(ada.page)).startsWith("a\n"), 10_000);
  await editorInFront(ada.page).click();
  await ada.page.keyboard.press("Control+End");
  const began = Date.now();
  for (const letter of letters) {
    await ada.page.keyboard.type(letter);
    await wait(120);
  }
  if (how === "offline") {
    // An editor that the server has not given its document is locked, and says so.
    await wait(3000);
    const locked = await toldOfIt();
    const taken = locked.map(({ text }) => onlyHers(text)).join("");
    check(taken === "", "without the server her editor took no key, so none could be lost", say(taken));
    check(locked.length > 0 && locked.every(({ label }) => label !== "synced"), "and it never said \"Synced\" meanwhile", say(locked.map(({ label }) => label)));
    ada.network.backend(false);
    ada.network.service("");
    const back = Date.now();
    const isOpen = await until(ada.page, async () => (await label(ada.page)) === "synced", 60_000);
    check(isOpen, "with the server back it opens by itself", `after ${((Date.now() - back) / 1000).toFixed(1)} s`);
    await typeAtEnd(ada.page, letters, 120);
  }
  await until(ada.page, async () => (await areSame(all.people, stored)) && onlyHers(await stored()).length > 0, 60_000);
  await wait(4000);
  const file = await stored();
  const told = await toldOfIt();
  const shown = told.map(({ text }) => onlyHers(text));
  const everShown = [...letters].filter((letter) => shown.some((text) => text.includes(letter))).join("");
  const gone = shown.findIndex((text, n) => n > 0 && [...shown[n - 1]].some((letter) => !text.includes(letter)));
  console.log(`        she typed ${letters.length} letters in ${((Date.now() - began) / 1000).toFixed(0)} s, of which the editor took ${everShown.length}; labels: ${told.map(({ label }) => label).filter((one, n, list) => one !== list[n - 1]).join(", ")}`);
  check(everShown.length > 5, "she could type");
  check(gone === -1, "nothing that was on her screen went from it", gone === -1 ? "" : say([told[gone - 1], told[gone]]));
  check(onlyHers(file) === everShown && file.startsWith("a\n") && file.split("ben was first").length === 2, "the file has all of it, and ben's, once", say(file));
  check(await areSame(all.people, stored), "both screens say what the file does", await allSaid(all.people, stored));
  const { beside } = await keptOf(all, entry);
  console.log(`        ${beside.length} of her saves were kept beside`);
};

const BEFORE = "score,name\n1,ada\n";
const WRITTEN = "score,name\n7,grace\n8,lin\n";
/** Every run that the file in front shows: whether it went well, or still goes, and what it printed. */
const runsOf = (page) =>
  page.locator('[data-region="file"]:visible [data-region="execution"]').evaluateAll((runs) => runs.map((one) => [one.dataset.ok, one.textContent.replace(/\s+/g, " ").trim().slice(0, 300)]));
const terminalOf = (page, most = 400) => page.locator('[data-region="file"]:visible [data-region="outputs"]').first().innerText({ timeout: 2000 }).then((text) => text.replace(/\s+/g, " ").trim().slice(0, most), () => "nothing");
/** Once the program that the file in front ran is over: whether it ended well, and what its terminal says. */
const endOf = async (page) => {
  await until(page, async () => (await runsOf(page)).length > 0 && (await runsOf(page)).every(([ok]) => ok !== "running"), 40_000);
  return [(await runsOf(page)).at(-1)?.[0], await terminalOf(page)];
};
/** A program of ada's writes `data.txt`, which is closed on her page, and the write waits. */
const programWrites = async (all, does, isOnlyWhole = false, program = `open("data.txt", "w").write(${say(WRITTEN)})\n`, isShort = false) => {
  const [ada, ben] = all.people;
  const data = await all.create("data.txt", BEFORE);
  await all.create("writer.py", program);
  await all.create("say.py", 'print("hello")\n');
  await wait(1500);
  // So that the kernel is up.
  await show(ada.page, "say.py");
  await wait(1500);
  await run(ada.page);
  await show(ada.page, "writer.py");
  await wait(2500);
  ada.way = { of: ({ op, id, content }) => (op === "write" || op === "save") && id === data.entry && !(isOnlyWhole && content?.content === ""), does };
  let isAsked = false;
  /** Every request of ada's about the file, and what the server answered. */
  const requests = [];
  const began = Date.now();
  const at = () => `${((Date.now() - began) / 1000).toFixed(1)} s`;
  ada.page.on("request", (request) => {
    if (!/\/(transactions|initialize)$/.test(request.url()) || !request.postData()?.includes(data.entry)) return;
    const body = JSON.parse(request.postData());
    for (const one of body.outbox ?? [body]) if (one.id === data.entry) requests.push(`${at()} asks ${one.op} ${one.transaction?.slice(-6)} on ${one.content_version?.slice(-6)} ${say(one.content)}`);
  });
  ada.page.on("response", async (response) => {
    const body = response.request().postData();
    if (!/\/transactions$/.test(response.url()) || !body?.includes(data.entry)) return;
    requests.push(`${at()} is told of ${JSON.parse(body).transaction?.slice(-6)}: ${response.status()} ${(await response.text().catch(() => "")).slice(0, 160)}`);
  });
  ada.page.on("request", (request) => /\/transactions$/.test(request.url()) && request.postData()?.includes(data.entry) && request.postData().includes('"write"') && (isAsked = true));
  // Its end is not waited for: it waits itself, until its write is answered.
  await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
  if (!(await until(ada.page, async () => isAsked, 20_000))) throw new Error("the program's write was never sent");
  if (isShort) return { ada, ben, data, requests };
  await wait(1500);
  const meanwhile = say([await runsOf(ada.page), await terminalOf(ada.page)]);
  if (does) check(/waiting to .*data\.txt/.test(meanwhile), "the terminal says what the program waits for", meanwhile);
  return { ada, ben, data, requests };
};
/** Stop, pressed as the write waits: long after it was first turned away, or right then. */
const stopped = (isEarly) => async (browser, name) => {
  const all = await enter(browser, name, ["ada", "ben"]);
  // In a `with`, whose end fails if the write does. Python ignores what goes wrong as it closes a file that nobody holds.
  const { ada, ben, data, requests } = await programWrites(all, "busy", false, `with open("data.txt", "w") as file:\n    file.write(${say(WRITTEN)})\n`, isEarly);
  await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Stop", exact: true }).click();
  const before = requests.length;
  const [ended, terminal] = await endOf(ada.page);
  check(ended === "false" && /may not have been saved/.test(terminal), "stopped, the program ends, and the terminal says that its write may not be saved", say([ended, terminal]));
  // Pressed early, the server is back at once, and the page may still be sending again what was turned away.
  if (isEarly) ada.letGo();
  await wait(10_000);
  const after = requests.slice(before).filter((one) => one.includes(" asks "));
  for (const request of requests) console.log(`        ${request}`);
  check(after.length === 0, "its write is not sent again once Stop was pressed", `${after.length} requests after it`);
  ada.letGo();
  await wait(20_000);
  for (const person of [ada, ben]) await show(person.page, "data.txt");
  await wait(2000);
  check((await data.stored()) === BEFORE && (await areSame([ada, ben], data.stored)), "20 s after the server is back the file and both screens are as they were", await allSaid([ada, ben], data.stored));
};
const program = (does, isTyped, isOnlyWhole) => async (browser, name) => {
  const all = await enter(browser, name, ["ada", "ben"]);
  const { ada, ben, data, requests } = await programWrites(all, does, isOnlyWhole);
  await show(ben.page, "data.txt");
  await noteWhatIsTold(ada.page);
  await show(ada.page, "data.txt");
  await wait(1500);
  const opened = await textInFront(ada.page);
  if (isTyped) await typeAtEnd(ada.page, "9,mine\n");
  // A page gives a request up after 30 s and sends it again, which a program must not be told is a failure.
  await wait(does === "hold" ? 36_000 : 4000);
  const during = [await textInFront(ada.page), await label(ada.page)];
  ada.letGo();
  const lands = [WRITTEN, ...(isTyped ? [`${BEFORE}9,mine\n`, `${WRITTEN}9,mine\n`] : [])];
  await until(ada.page, async () => lands.includes(await data.stored()) && (await areSame([ada, ben], data.stored)), 60_000);
  await wait(6000);
  const file = await data.stored();
  console.log(`        opened, it said ${say(opened)}; before the write was through ${say(during)}; in the end the file says ${say(file)}`);
  check(lands.includes(file), "the file is whole: all of the write, or what was typed", say(file));
  check(await areSame([ada, ben], data.stored), "both screens say what the file does", await allSaid([ada, ben], data.stored));
  const { versions, beside } = await keptOf(all, data.entry);
  for (const request of requests) console.log(`        ${request}`);
  const told = await ada.page.evaluate(() => window.__told);
  await show(ada.page, "writer.py");
  const [ended, terminal] = await endOf(ada.page);
  // Somebody typed in the file before its write was through: the program may be told that it was refused.
  if (isTyped) console.log(`        the program ended ${say([ended, terminal])}`);
  else check(ended === "true" && file === WRITTEN, "the program ended well, once its write was in the file", say([ended, terminal]));
  // The program's own file is in front until `data.txt` is.
  const synced = told.filter(({ label, text }) => label === "synced" && !text.startsWith("open("));
  // What she typed may be with the documents' host and in the file a moment later, which is saved.
  const untrue = synced.filter(({ t, text }) => !versions.some((one) => one.text === text && one.at <= t + (isTyped ? 7000 : 100)));
  check(untrue.length === 0, `each of the ${synced.length} times that it said "Synced", the server had that text`, say(untrue.slice(0, 2)));
  if (isTyped) {
    const drafts = beside.length;
    check(file !== `${BEFORE}9,mine\n` || drafts > 0, "and what didn't get to the file is in her history", `${drafts} kept`);
  }
};

/** A program reads a file and is done with it, ben saves it, and the program writes what it made of what it read. */
const stale = (isOpen) => async (browser, name) => {
  const all = await enter(browser, name, ["ada", "ben"]);
  const { people: [ada, ben], ask } = all;
  const data = await all.create("data.txt", BEFORE);
  await all.create("say.py", 'print("hello")\n');
  await all.create("reads.py", 'import time\ntext = open("data.txt").read()\nprint("it was read", flush=True)\ntime.sleep(20)\nwith open("data.txt", "w") as file:\n    file.write(text + "8,program\\n")\n');
  await wait(1500);
  await show(ada.page, "say.py");
  await wait(1500);
  await run(ada.page);
  await show(ben.page, "data.txt");
  if (isOpen) await show(ada.page, "data.txt");
  await show(ada.page, "reads.py");
  await wait(2500);
  await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
  if (!(await until(ada.page, async () => /it was read/.test(await terminalOf(ada.page)), 30_000))) throw new Error("the program never read the file");
  await typeAtEnd(ben.page, "9,hedy\n");
  if (!(await until(ben.page, async () => (await data.stored()) === `${BEFORE}9,hedy\n`, 12_000))) throw new Error("nothing is shown by this run: ben's line got to the file too late");
  const [ended, terminal] = await endOf(ada.page);
  if (isOpen) {
    await wait(3000);
    const lines = (await data.stored()).split("\n");
    check(ended === "true" && ["score,name", "1,ada", "9,hedy", "8,program", ""].every((line) => lines.filter((one) => one === line).length === 1), "the file has ben's line and the program's, once each", say([ended, await data.stored(), terminal]));
    await show(ada.page, "data.txt");
    await wait(2000);
    return check(await areSame([ada, ben], data.stored), "both screens say what the file does", await allSaid([ada, ben], data.stored));
  }
  check(ended === "false" && /PermissionError/.test(terminal) && /somebody else had changed it/.test(terminal), "its write is refused, and the terminal says why", say([ended, terminal]));
  await wait(3000);
  check((await data.stored()) === `${BEFORE}9,hedy\n`, "the file has ben's line still", say(await data.stored()));
  const { versions } = await ask(`entries/${data.entry}/history?limit=20`);
  const texts = [];
  for (const one of versions) texts.push([one.origin, one.standing, (await ask(`entries/${data.entry}/content?content=${one.transaction}`)).content]);
  check(texts.some(([, standing, text]) => standing !== "applied" && text === `${BEFORE}8,program\n`), "and what the program wrote is in its History, beside the file", say(texts));
  await show(ada.page, "data.txt");
  await wait(2000);
  check(await areSame([ada, ben], data.stored), "both screens say what the file does", await allSaid([ada, ben], data.stored));
};
const scenarios = {
  late: late("quick"),
  "late-slow": late("slow"),
  "late-offline": late("offline"),
  program: program("hold", false),
  "program-free": program("", false),
  "program-busy": program("busy", false),
  "program-whole": program("busy", false, true),
  "program-typed": program("busy", true),
  "program-stopped": stopped(false),
  "program-stopped-early": stopped(true),
  "cpp-stopped": async (browser, name) => {
    const all = await enter(browser, name, ["ada"]);
    const [ada] = all.people;
    const [one, two] = [await all.create("one.txt", "1\n"), await all.create("two.txt", "2\n")];
    await all.create("hello.cpp", '#include <cstdio>\nint main() { puts("hello"); }\n');
    await all.create("both.cpp", '#include <fstream>\nint main() {\n  std::ofstream("one.txt") << "by the program\\n";\n  std::ofstream("two.txt") << "by the program\\n";\n}\n');
    await wait(1500);
    // So that the compiler is here.
    await show(ada.page, "hello.cpp");
    await wait(1500);
    await run(ada.page);
    await show(ada.page, "both.cpp");
    await wait(2500);
    const writes = [];
    ada.page.on("request", (request) => {
      if (!/\/transactions$/.test(request.url())) return;
      const { op, id } = JSON.parse(request.postData() ?? "{}");
      if (op === "write") writes.push(id === one.entry ? "one.txt" : id === two.entry ? "two.txt" : id);
    });
    ada.way = { of: ({ op }) => op === "write", does: "busy" };
    await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
    const isTold = await until(ada.page, async () => /waiting to save one\.txt/.test(await terminalOf(ada.page)), 60_000);
    check(isTold, "the terminal says that the program waits to save one.txt", say(await terminalOf(ada.page)));
    await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Stop", exact: true }).click();
    const [ended, terminal] = await endOf(ada.page);
    check(ended === "false" && /one\.txt/.test(terminal) && /two\.txt/.test(terminal), "stopped, it ends, and the terminal names both files as not saved", say([ended, terminal]));
    const before = writes.length;
    await show(ada.page, "two.txt");
    await wait(2000);
    await typeAtEnd(ada.page, "mine.\n");
    ada.letGo();
    await until(ada.page, async () => (await two.stored()) === "2\nmine.\n", 20_000);
    await wait(20_000);
    check(writes.length === before && before > 0 && !writes.includes("two.txt"), "no write goes out once it was stopped", say(writes));
    check((await one.stored()) === "1\n", "one.txt says what it did", say(await one.stored()));
    check((await two.stored()) === "2\nmine.\n" && (await textInFront(ada.page)) === "2\nmine.\n", "and two.txt what she typed in it", say([await two.stored(), await textInFront(ada.page)]));
  },

  unreadable: async (browser, name) => {
    const all = await enter(browser, name, ["ada"]);
    const [ada] = all.people;
    await all.create("say.py", 'print("hello")\n');
    await all.create("helper.py", 'word = "helped"\n');
    await all.create(
      "adds.py",
      `import os
import helper
print("listed", "data.txt" in os.listdir(), helper.word)
def told(what, do):
    try:
        print(what, do())
    except OSError as error:
        print(what, "raises", type(error).__name__)
def add():
    with open("data.txt", "a") as file:
        file.write("9,more\\n")
    return "went well"
def begin():
    if not os.path.exists("data.txt"):
        with open("data.txt", "w") as file:
            file.write("begun\\n")
        return "found none"
    return "found it"
told("add", add)
told("begin", begin)
`,
    );
    await all.create("reads.py", 'print(open("slow.txt").read())\n');
    await wait(1500);
    await show(ada.page, "say.py");
    await wait(1500);
    await run(ada.page);
    await show(ada.page, "adds.py");
    await wait(2500);
    // From before there is the file: her page would have read it as it heard of it.
    let answers = 500;
    const known = new Set((await all.ask("initialize", { outbox: [] })).entries.map(({ id }) => id));
    let refusals = 0;
    await ada.context.route(/\/entries\/[^/]+\/content/, async (route) => {
      if (answers === 200 || known.has(route.request().url().match(/\/entries\/([^/]+)\//)[1])) return route.fallback();
      refusals += 1;
      await route.fulfill({ status: answers, body: "" });
    });
    const data = await all.create("data.txt", BEFORE);
    await wait(2500);
    const press = (what) => ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: what, exact: true }).click({ timeout: 10_000 });
    /** The file in front, run: whether it ended well and what it printed, if it ends within `most` ms. */
    const runIt = async (most = 60_000) => {
      const before = (await runsOf(ada.page)).length;
      await press("Run");
      const isOver = await until(ada.page, async () => (await runsOf(ada.page)).length > before && (await runsOf(ada.page)).every(([ok]) => ok !== "running"), most);
      return { isOver, terminal: await terminalOf(ada.page, 4000) };
    };
    const broken = await runIt();
    if (refusals === 0) throw new Error(`nothing is shown by this run: her page never asked what data.txt says; ${broken.terminal}`);
    check(broken.isOver && /listed True helped/.test(broken.terminal), "a program beside a file that can't be read runs, finds it in the folder, and imports what is there", say(broken).slice(0, 700));
    check(/add raises OSError/.test(broken.terminal), "to open the file raises an OSError", broken.terminal.slice(-300));
    check(/begin found it/.test(broken.terminal), "to ask whether it is there answers that it is");
    check(/data\.txt can't be read/.test(broken.terminal), "and the terminal says why", broken.terminal.slice(0, 200));
    await wait(3000);
    check((await data.stored()) === BEFORE, "the file says what it did", say(await data.stored()));
    answers = 200;
    const well = await runIt();
    await wait(3000);
    check(well.isOver && (await data.stored()) === `${BEFORE}9,more\n`, "once it can be read, the same program adds its line", say([well.isOver, await data.stored()]));

    // One that waits for a server which is busy, for as long as that takes, until Stop.
    answers = 503;
    await all.create("slow.txt", "here at last\n");
    await show(ada.page, "reads.py");
    await wait(1500);
    const { isOver: isOverAlone } = await runIt(8000);
    check(!isOverAlone && /waiting to read slow\.txt/.test(await terminalOf(ada.page)), "a program waits for a file while the server is busy, and says so", say(await terminalOf(ada.page)));
    await press("Stop");
    check(await until(ada.page, async () => (await runsOf(ada.page)).every(([ok]) => ok !== "running"), 15_000), "Stop ends it", say(await runsOf(ada.page)));
    answers = 200;
    const again = await runIt();
    check(again.isOver && /here at last/.test(again.terminal), "and the next run reads the file", say(again));
  },

  stale: stale(false),
  "stale-open": stale(true),

  idioms: async (browser, name) => {
    const all = await enter(browser, name, ["ada"]);
    const [ada] = all.people;
    const rows = await all.create("rows.json", '{"rows": [10, 20, 30, 40, 50, 60]}');
    const kept = await all.create("kept.txt", "the old one, and longer\n");
    await all.create(
      "tidies.py",
      `import json, os
with open("rows.json", "r+") as file:
    all = json.load(file)
    file.seek(0)
    json.dump({"rows": all["rows"][:1]}, file)
    file.truncate()
print("reads", json.load(open("rows.json")))
with open("kept.txt.new", "w") as file:
    file.write("the new one\\n")
os.replace("kept.txt.new", "kept.txt")
print("has", open("kept.txt").read().strip(), sorted(one for one in os.listdir() if "kept" in one))
`,
    );
    await wait(1500);
    await show(ada.page, "tidies.py");
    await wait(1500);
    await run(ada.page);
    const [ended, terminal] = await endOf(ada.page);
    check(ended === "true" && /reads \{'rows': \[10\]\}/.test(terminal) && /has the new one \['kept\.txt'\]/.test(terminal), "the program reads back what it wrote", say([ended, terminal]));
    await wait(3000);
    check((await rows.stored()) === '{"rows": [10]}', "a shorter text written over a longer one, and cut off there, is the whole file", say(await rows.stored()));
    check((await kept.stored()) === "the new one\n", "os.replace puts the new file in the old one's place, with its history", say(await kept.stored()));
    const names = (await all.ask("initialize", { outbox: [] })).entries.filter(({ deleted, name }) => !deleted && name.startsWith("kept")).map(({ name }) => name);
    check(!names.includes("kept.txt.new"), "and there is no other", say(names));
  },

  log: async (browser, name) => {
    const all = await enter(browser, name, ["ada", "ben"]);
    const { people: [ada, ben], ask } = all;
    await all.create("say.py", 'print("hello")\n');
    await wait(1500);
    await show(ada.page, "say.py");
    await wait(1500);
    await run(ada.page);
    // Closed on her page, and then open there, where both can be had.
    for (const isOpen of [false, true]) {
      const file = isOpen ? "open.txt" : "closed.txt";
      const log = await all.create(file, "start\n");
      await all.create(`${file}.py`, `import time\nlog = open("${file}", "a")\nprint("it is open", flush=True)\ntime.sleep(18)\nprint("reads", open("${file}").read().split())\nlog.write("by the program\\n")\nlog.close()\nprint("closed")\n`);
      await wait(1500);
      await show(ben.page, file);
      if (isOpen) await show(ada.page, file);
      await wait(1500);
      await show(ada.page, `${file}.py`);
      await wait(2000);
      await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
      if (!(await until(ada.page, async () => /it is open/.test(await terminalOf(ada.page)), 30_000))) throw new Error("the program never opened the file");
      await typeAtEnd(ben.page, "ben's.\n");
      if (!(await until(ben.page, async () => (await log.stored()) === "start\nben's.\n", 12_000))) throw new Error("nothing is shown by this run: ben's line got to the file too late");
      const [ended, terminal] = await endOf(ada.page);
      check(/reads \['start', "ben's\."\]/.test(terminal), `${file}: the program, which had it open, reads it again and sees ben's line`, say(terminal));
      await wait(4000);
      const said = await log.stored();
      if (isOpen) check(ended === "true" && ["start", "ben's.", "by the program", ""].every((line) => said.split("\n").filter((one) => one === line).length === 1), "open.txt has ben's line and the program's, once each", say([ended, said, terminal]));
      else {
        check(ended === "false" && /somebody else had changed it/.test(terminal), "closed.txt: what it writes then is refused, and the terminal says why", say([ended, terminal]));
        check(said === "start\nben's.\n", "the file has ben's line still", say(said));
        const { versions } = await ask(`entries/${log.entry}/history?limit=20`);
        const texts = [];
        for (const one of versions) texts.push([one.origin, one.standing, (await ask(`entries/${log.entry}/content?${one.kept ? `kept=${one.kept}` : `content=${one.transaction}`}`)).content]);
        check(texts.some(([, standing, text]) => standing !== "applied" && text === "start\nby the program\n"), "and what the program wrote is in its History", say(texts));
      }
      await show(ada.page, file);
      await wait(2000);
      check(await areSame([ada, ben], log.stored), "both screens say what the file does", await allSaid([ada, ben], log.stored));
    }
  },

  "no-kernel": async (browser, name) => {
    const all = await enter(browser, name, ["ada"]);
    const [ada] = all.people;
    // The page has two kernels, and a run waits only while both are taken.
    const others = ["one.py", "two.py"];
    for (const other of others) await all.create(other, 'import time\nprint("it has begun", flush=True)\ntime.sleep(600)\n');
    const program = await all.create("third.py", 'print("as it was")\n');
    await wait(1500);
    const press = (what) => ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: what, exact: true }).click({ timeout: 10_000 });
    for (const other of others) {
      await show(ada.page, other);
      await wait(1500);
      await press("Run");
      if (!(await until(ada.page, async () => /it has begun/.test(await terminalOf(ada.page)), 60_000))) throw new Error(`${other} never began`);
    }
    await show(ada.page, "third.py");
    await wait(2000);
    await typeAtEnd(ada.page, 'print("typed before")\n', 20);
    const before = new Set(ada.sent.keys());
    await press("Run");
    const pressed = await textInFront(ada.page);
    await typeAtEnd(ada.page, 'print("typed since")\n', 60);
    await wait(3000);
    check((await runsOf(ada.page)).at(-1)?.[0] === "running" && !/as it was/.test(await terminalOf(ada.page)), "with both kernels taken the run waits, and she types on", say(await runsOf(ada.page)));
    await show(ada.page, "one.py");
    await press("Stop");
    await show(ada.page, "third.py");
    const [ended, terminal] = await endOf(ada.page);
    check(ended === "true" && /as it was typed before/.test(terminal) && !/typed since/.test(terminal), "what ran is what was there as she pressed Run", say([ended, terminal]));
    await wait(4000);
    const [taken] = [...ada.sent].filter(([id, { op }]) => op === "snapshot" && !before.has(id)).map(([id]) => id);
    const { entries } = await all.ask(`snapshots/${taken}`);
    const rebuilt = await all.ask("reconstruction", { snapshot: taken, entries: entries.filter((one) => one.entry === program.entry).map((one) => ({ ...one, id: one.entry })) });
    check(rebuilt.entries[0]?.content?.content === pressed, "and what the run's snapshot names", say([rebuilt.entries[0]?.content?.content, pressed]));
    check(/typed since/.test(await program.stored()), "what she typed since is in the file", say(await program.stored()));
  },


  snapshot: async (browser, name) => {
    const all = await enter(browser, name, ["ada", "ben"]);
    const { ada, ben, data } = await programWrites(all, "busy");
    await show(ben.page, "data.txt");
    await wait(1500);
    await typeAtEnd(ben.page, "9,hedy\n");
    if (!(await until(ben.page, async () => (await data.stored()).includes("9,hedy"), 20_000))) throw new Error("ben's typing never got to the file");
    await wait(1500);
    await show(ada.page, "data.txt");
    await wait(2500);
    const shown = await textInFront(ada.page);
    await show(ada.page, "say.py");
    await wait(1500);
    const before = new Set(ada.sent.keys());
    await run(ada.page);
    await until(ada.page, async () => [...ada.sent].some(([id, { op }]) => op === "snapshot" && !before.has(id)), 20_000);
    const [taken] = [...ada.sent].filter(([id, { op }]) => op === "snapshot" && !before.has(id)).map(([id]) => id);
    ada.letGo();
    await wait(6000);
    const { entries } = await all.ask(`snapshots/${taken}`);
    const rebuilt = await all.ask("reconstruction", { snapshot: taken, entries: entries.filter((one) => one.entry === data.entry).map((one) => ({ ...one, id: one.entry })) });
    const named = rebuilt.entries[0]?.content?.content;
    check(shown.includes("9,hedy"), "her screen says what ben typed", say(shown));
    check(named === shown, "the snapshot of her run names what her screen said", say([named, shown]));
    await show(ada.page, "data.txt");
    await wait(3000);
    check(await areSame([ada, ben], data.stored), "both screens say what the file does", await allSaid([ada, ben], data.stored));
  },

  refused: async (browser, name) => {
    const all = await enter(browser, name, ["ada", "ben"]);
    const [ada, ben] = all.people;
    const notes = await all.create("notes.txt", "a\n");
    for (const { page } of all.people) await show(page, "notes.txt");
    await wait(2500);
    ben.network.service("closed");
    await until(ben.page, async () => (await label(ben.page)) === "saved-not-live", 15_000);
    ben.way = { of: ({ op }) => op === "save", does: "busy" };
    await noteWhatIsTold(ben.page);
    await typeAtEnd(ben.page, "not to be saved\n");
    await until(ben.page, async () => [...ben.sent.values()].some(({ op, content }) => op === "save" && content.includes("not to be saved")), 10_000);
    query(`UPDATE workspaces SET force_readonly_for_others = true WHERE id = '${ada.workspace}'`);
    ben.letGo();
    await until(ben.page, async () => (await label(ben.page)) === "not-saved", 40_000);
    await wait(8000);
    const said = (await ben.page.evaluate(() => window.__told)).filter(({ text }) => text.includes("not to be saved"));
    const labels = said.map(({ label }) => label).filter((one, n, list) => one !== list[n - 1]);
    check(!(await notes.stored()).includes("not to be saved"), "the file hasn't got it");
    check(!labels.some((one) => ["synced", "saved-not-live"].includes(one)), "the toolbar never said that it is saved", labels.join(", "));
    check(["not-saved", "not-all-in-the-file"].includes(labels.at(-1)), "and says in the end that it isn't", labels.at(-1));
    query(`UPDATE workspaces SET force_readonly_for_others = false WHERE id = '${ada.workspace}'`);
    await typeAtEnd(ben.page, "and this is\n");
    check(await until(ben.page, async () => (await notes.stored()) === "a\nnot to be saved\nand this is\n", 40_000), "once he may write again, the next key brings all of it", say(await notes.stored()));
    ben.network.service("");
    check(await until(ada.page, async () => areSame(all.people, notes.stored), 40_000), "and both screens say so", await allSaid(all.people, notes.stored));
  },

  rescue: async (browser, name) => {
    const all = await enter(browser, name, ["ada", "ben"]);
    const [ada, ben] = all.people;
    const notes = await all.create("notes.txt", "a\n");
    for (const { page } of all.people) await show(page, "notes.txt");
    await wait(2500);
    await typeAtEnd(ada.page, "ada was first\n");
    if (!(await until(ada.page, async () => (await notes.stored()) === "a\nada was first\n" && (await areSame(all.people, notes.stored)), 20_000))) throw new Error("ada's line never got to the file");
    await wait(6000);
    const before = (await keptOf(all, notes.entry)).versions.length;
    // Nothing of ben's gets to the backend, and the host has it for a second before it stores it.
    ben.network.backend(true);
    let isUnstored = false;
    try {
      await typeAtEnd(ben.page, "by ben alone\n", 5);
      const isThere = await until(ada.page, async () => (await textInFront(ada.page)).includes("by ben alone"), 10_000);
      docker("kill", HOST);
      await ben.context.close();
      isUnstored = isThere && !(storedDocument(notes.entry).text ?? "").includes("by ben alone") && !(await notes.stored()).includes("by ben alone");
      if (!isUnstored) throw new Error(`${isThere ? "the host had stored it already" : "it never got to ada"}: nothing is shown by this run`);
      const isSaved = await until(ada.page, async () => (await notes.stored()) === "a\nada was first\nby ben alone\n", 60_000);
      check(isSaved, "what only the dead host and a page that is gone had is in the file", say(await notes.stored()));
      await wait(2000);
      const { versions } = await keptOf(all, notes.entry);
      check(versions.length === before + 1 && versions.at(-1).origin === "rescue", "saved once, as a rescue", say(versions.slice(before - 1).map(({ origin, text }) => [origin, text])));
      await openHistory(ada.page);
      const rows = await rowsOf(ada.page);
      console.log(`        History: ${rows.slice(0, 4).map(say).join(" ")}`);
      check(/saved from the shared document,? by /.test(rows[0] ?? "") && rows[0].includes(ada.email), "History says that it was saved from the shared document, by her", say(rows[0]));
      await ada.page.keyboard.press("Escape");
    } finally {
      docker("start", HOST);
    }
    await until(ada.page, async () => (await label(ada.page)) === "synced", 60_000);
    await typeAtEnd(ada.page, "and this is ada's\n");
    check(await until(ada.page, async () => (await notes.stored()) === "a\nada was first\nby ben alone\nand this is ada's\n", 30_000), "what she types then is in the file", say(await notes.stored()));
    await wait(3000);
    const last = (await keptOf(all, notes.entry)).versions.at(-1);
    await openHistory(ada.page);
    // It may show what it knew before, for a moment.
    const isAtOnce = / typing by /.test((await rowsOf(ada.page))[0]);
    await until(ada.page, async () => / typing by /.test((await rowsOf(ada.page))[0]), 10_000);
    const rows = await rowsOf(ada.page);
    if (!isAtOnce) console.log(`        History opened without the last version, and showed it later: ${rows.slice(0, 4).map(say).join(" ")}`);
    check(last.origin === "typing" && / typing by /.test(rows[0]) && rows[0].includes(ada.email), "and is said to be her typing", say([last.origin, rows[0]]));
  },

  moment: async (browser, name) => {
    // The editor draws only the lines in view, and there will be 120.
    const all = await enter(browser, name, ["ada", "ben"], 3200);
    const [, ben] = all.people;
    const notes = await all.create("notes.txt", "top\n");
    for (const { page } of all.people) await show(page, "notes.txt");
    await wait(2500);
    let savedAt = 0;
    ben.page.on("request", (request) => /\/transactions$/.test(request.url()) && request.postData()?.includes('"save"') && (savedAt = Date.now()));
    /** How long after the last key the save goes. */
    const lags = [];
    const words = [];
    const written = [];
    const failed = [];
    for (let n = 0; n < 60; n++) {
      // With a full stop, or Enter accepts what the editor suggests: `w0w1` for "w10".
      const word = `w${n}.`;
      words.push(word);
      await typeAtEnd(ben.page, `${word}\n`, 15);
      const last = Date.now();
      if (lags.length < 3) {
        await wait(2500);
        lags.push(savedAt - last);
        continue;
      }
      const lag = lags.reduce((sum, one) => sum + one, 0) / lags.length;
      await wait(Math.max(0, lag - 170 + Math.random() * 300));
      const line = `written ${n}`;
      await notes.write((text) => `${line}\n${text}`).then(() => written.push(line), (reason) => failed.push(reason));
      await wait(600 + Math.random() * 1400);
    }
    await until(ben.page, async () => areSame(all.people, notes.stored), 40_000);
    await wait(4000);
    const { versions, beside } = await keptOf(all, notes.entry);
    const count = (text, line) => text.split("\n").filter((one) => one === line).length;
    const lacking = [];
    const seen = [];
    for (const one of versions) {
      if (one.origin === "write") seen.push(...written.filter((line) => count(one.text, line) > 0 && !seen.includes(line)));
      else for (const line of seen) if (count(one.text, line) !== 1) lacking.push(`${one.origin} version ${one.position} has ${line} ${count(one.text, line)} times`);
    }
    const file = await notes.stored();
    const origins = {};
    for (const { origin } of versions) origins[origin] = (origins[origin] ?? 0) + 1;
    console.log(`        ${written.length} writes, ${failed.length} given up; a save goes ${lags.map(Math.round).join(", ")} ms after the last key; versions: ${say(origins)}; ${beside.filter(({ origin }) => origin === "typing").length} saves kept beside, ${beside.filter(({ origin }) => origin === "write").length} writes refused for being late`);
    check(lacking.length === 0, "no version after a write lacks it", `${lacking.length}; ${lacking.slice(0, 3).join("; ")}`);
    const wrong = [...words, ...written].filter((line) => count(file, line) !== 1);
    check(wrong.length === 0, `all ${words.length} words and ${written.length} writes are in the file, once`, wrong.slice(0, 6).join(", "));
    const screens = await Promise.all(all.people.map(({ page }) => textInFront(page)));
    check(screens.every((one) => one === file), "both screens say what the file does", `${say(screens.map((one) => one.split("\n").length))} lines on them, ${file.split("\n").length} in the file`);
  },

  solo: async (browser, name) => solo(browser, name, false),
  "solo-slow": async (browser, name) => solo(browser, name, true),
  "solo-beside": async (browser, name) => {
    const all = await enter(browser, name, ["ada"]);
    const [ada] = all.people;
    const notes = await all.create("notes.txt", "a\n");
    await show(ada.page, "notes.txt");
    await wait(1500);
    await typeAtEnd(ada.page, "before\n");
    await wait(4000);
    docker("stop", HOST);
    await wait(3000);
    await notes.write((text) => `written\n${text}`);
    await wait(1000);
    await typeAtEnd(ada.page, "while it waits\n");
    await wait(4000);
    await openHistory(ada.page);
    const rows = await rowsOf(ada.page);
    console.log(`        History: ${rows.slice(0, 6).map(say).join(" ")}`);
    const beside = rows.find((row) => /kept beside/i.test(row));
    check(beside !== undefined, "her history has what she typed, kept beside the file", say(rows.slice(0, 4)));
    await ada.page.keyboard.press("Escape");
    docker("start", HOST);
    check(await until(ada.page, async () => (await notes.stored()) === "written\na\nbefore\nwhile it waits\n" && (await areSame([ada], notes.stored)), 60_000), "with the host back the file and the screen have both", await allSaid([ada], notes.stored));
  },

  together: async (browser, name) => {
    const all = await enter(browser, name, ["ada", "ben"]);
    const notes = await all.create("notes.txt", "The start.\n\n\n\n\nThe end.\n");
    for (const { page } of all.people) await show(page, "notes.txt");
    await wait(2500);
    const text = "The reaction is slower when it is cold, because fewer of the molecules have what it takes. We saw that twice, and once we did not. ".split(" ");
    const end = Date.now() + 180_000;
    await Promise.all(
      all.people.map(async ({ page }, n) => {
        await editorInFront(page).click();
        await page.keyboard.press("Control+Home");
        for (let down = 0; down < 1 + n * 3; down++) await page.keyboard.press("ArrowDown");
        for (let word = 0; Date.now() < end; word++) {
          await page.keyboard.type(`${text[word % text.length]} `, { delay: 90 + Math.random() * 90 });
          // To think: now and then, and now and then for longer.
          const what = Math.random();
          if (what < 0.12) await wait(800 + Math.random() * 1500);
          else if (what < 0.17) await wait(4000 + Math.random() * 6000);
        }
      }),
    );
    check(await until(all.people[0].page, async () => areSame(all.people, notes.stored), 30_000), "the file and both screens say the same", await allSaid(all.people, notes.stored));
    await wait(3000);
    const { versions, beside } = await keptOf(all, notes.entry);
    const origins = {};
    for (const { origin } of versions) origins[origin] = (origins[origin] ?? 0) + 1;
    const accepted = origins.typing ?? 0;
    console.log(`        ${accepted + beside.length} saves in three minutes: ${accepted} became versions, ${beside.length} were kept beside (${Math.round((100 * beside.length) / (accepted + beside.length))}%); versions: ${say(origins)}`);
    for (const { page, name } of all.people) {
      await page.locator('[data-region="history-offer"]:visible').first().click();
      await page.locator('[data-region="version"]').first().waitFor({ timeout: 20_000 });
      const closed = await rowsOf(page);
      const lines = await page.locator('[data-region="history"]').innerText();
      console.log(`        ${name}'s History as it opens: ${closed.length} rows\n${lines.replace(/\n+/g, " | ").slice(0, 900)}`);
      if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/together-${name}.png` });
      await page.keyboard.press("Escape");
    }
  },
};
const rowsOf = (page) => page.locator('[data-region="version"]').evaluateAll((all) => all.map((one) => one.innerText.replace(/\s+/g, " ").trim()));

/** One person types and runs at once, three times. */
const solo = async (browser, name, isSlow) => {
  const all = await enter(browser, name, ["ada"]);
  const [ada] = all.people;
  const code = await all.create("solo.py", 'print("one")\n');
  await show(ada.page, "solo.py");
  await wait(1500);
  await run(ada.page);
  if (isSlow) ada.way = { of: () => true, does: "slow" };
  const texts = [];
  for (let n = 0; n < 3; n++) {
    await typeAtEnd(ada.page, `print("more ${n}`, 60);
    // Whatever the editor closes by itself is there already.
    texts.push(await textInFront(ada.page));
    await ada.page.locator('[data-region="file"]:visible').getByRole("button", { name: "Run", exact: true }).click();
    await wait(isSlow ? 9000 : 5000);
    await editorInFront(ada.page).click();
    await ada.page.keyboard.press("Control+End");
    await ada.page.keyboard.press("Enter");
  }
  await wait(5000);
  const { versions, beside } = await keptOf(all, code.entry);
  const runs = versions.filter(({ origin }) => origin === "run");
  console.log(`        versions: ${versions.map(({ origin, by }) => `${origin}${by ? "" : " by nobody"}`).join(", ")}; ${beside.length} kept beside`);
  for (const [n, text] of texts.entries()) check(runs.some((one) => one.text === text && one.by !== ""), `what she ran the ${["first", "second", "third"][n]} time is a version, hers, from a run`, say(text));
  check(beside.length === 0, "and nothing of hers was kept beside", `${beside.length}`);
  await openHistory(ada.page);
  const rows = await rowsOf(ada.page);
  console.log(`        History: ${rows.slice(0, 6).map(say).join(" ")}`);
  check(rows.filter((row) => /\brun\b/.test(row) && row.includes(ada.email)).length >= texts.length, 'History says "run" and her name of each');
};

for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(scenarios)) {
  console.log(`\n${name}`);
  const browser = await launch();
  try {
    await scenarios[name](browser, name);
  } catch (reason) {
    check(false, `${name} ran to its end`, String(reason?.stack ?? reason).split("\n").slice(0, 3).join(" ").slice(0, 400));
  } finally {
    await browser.close();
    if (name === "solo-beside") docker("start", HOST);
  }
}
if (process.env.FAULT) check(planted > 0, "the fault was in");
process.exit(finish());
