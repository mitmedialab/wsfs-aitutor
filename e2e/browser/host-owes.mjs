/**
 * What the documents' host owes when nobody has a file open, and what it says of
 * itself at `/health`.
 *
 *   owed      a document says more than its file does, everybody has gone, and the
 *             last thing that came was a save that brought nothing, with the host
 *             away. Once the host is there the file comes to say it, though nobody
 *             opens it, and nothing is waiting any more
 *   health    the host is started with the backend silent (paused): 503, `backend-silent`. The
 *             backend is started: 200 within seconds, and people can type
 *   fenced    a file is written from outside. The backend is paused as the host stores
 *             the document with that write in it, and the host is killed. The next host
 *             asks for the document, and the backend goes on with both requests at
 *             hand. Whichever it sees to first, the write is in the file once. The host
 *             that died may store nothing once the next has loaded: 412. Up to 24
 *             times, until that has been seen
 *
 *   DEV_ID=<id> node e2e/browser/host-owes.mjs
 *
 * It stops containers, those of the stack that DEV_ID names.
 */
import { execFileSync, spawn } from "node:child_process";
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { backendIsBack, classmates, container, docker, editorInFront, health, healthUntil, show, storedDocument, textInFront, wait } from "./people.mjs";

if (process.env.DEV_ID === undefined) throw new Error("say which stack's host to stop: DEV_ID=<id>");
const [HOST, BACKEND] = [container("hocuspocus"), container("backend")];
const say = (value) => JSON.stringify(value);

const scenarios = {
  owed: async (browser) => {
    const { people, ask, create } = await classmates(browser, "owed", ["ada", "ben"], { height: 1200 });
    const [ada, ben] = people;
    const notes = await create("notes.txt", "a\n");
    for (const { page } of people) await show(page, "notes.txt");
    await wait(2500);
    const first = (await ask("initialize", { outbox: [] })).entries.find((one) => one.id === notes.entry);
    await editorInFront(ben.page).click();
    await ben.page.keyboard.press("Control+End");
    await ben.page.keyboard.type("ben's line\n", { delay: 40 });
    if (!(await until(ben.page, async () => (await notes.stored()) === "a\nben's line\n", 20_000))) throw new Error("ben's line never got to the file");
    await wait(3000);

    // The backend hears no more from either page. The host stores what ada types, and makes no version of it as long as she types.
    for (const { network } of people) network.backend(true);
    await editorInFront(ada.page).click();
    await ada.page.keyboard.press("Control+End");
    let isOver = false;
    const typing = (async () => {
      for (let n = 0; !isOver && n < 400; n++) await ada.page.keyboard.type(`${n} `, { delay: 60 });
    })();
    const isAhead = await until(ada.page, async () => (storedDocument(notes.entry).text ?? "").includes("ben's line\n0 1 2 "), 20_000);
    docker("kill", HOST);
    isOver = true;
    await typing;
    await browser.close();
    const document = storedDocument(notes.entry).text;
    if (!isAhead || (await notes.stored()) === document) throw new Error(`the document never said more than the file: ${say([await notes.stored(), document])}`);
    console.log(`        the file has ${(await notes.stored()).length} characters, its document ${document.length}`);

    const now = (await ask("initialize", { outbox: [] })).entries.find((one) => one.id === notes.entry);
    const id = Date.now().toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2") + crypto.randomUUID().slice(13).replace(/^-4/, "-7");
    const answer = await ask("transactions", { op: "save", transaction: id, id: notes.entry, document: now.document, content_version: first.content_version, content: "a\nold\n", update: "AAA=" });
    check(answer.draft === true && !answer.rejected, "a save that brings nothing is kept beside the file", say(answer));
    await wait(8000);
    check((await notes.stored()) !== document, "with the host away the file lacks what its document says");
    docker("start", HOST);
    const began = Date.now();
    while ((await notes.stored()) !== document && Date.now() - began < 120_000) await wait(250);
    check((await notes.stored()) === document, "the file comes to say it, and nobody opened it", `${((Date.now() - began) / 1000).toFixed(1)} s after the host was started`);
    const said = await healthUntil(({ ok, waiting, unstored, unmerged }) => ok && waiting + unstored + unmerged === 0, 60_000);
    check(said.status === 200 && said.ok && said.waiting === 0, "and the host says that it is well and owes nothing", `after ${said.after.toFixed(1)} s more: ${say(said)}`);
  },

  health: async (browser) => {
    const before = await healthUntil(({ ok }) => ok, 20_000);
    check(before.status === 200, "it is well before", say(before));
    // Paused, not stopped: a stopped container's name goes, and some networks (a
    // sandbox's) answer for any name that isn't there, which is not silence.
    docker("pause", BACKEND);
    try {
      docker("restart", HOST);
      const silent = await healthUntil(({ status }) => status === 503, 60_000);
      check(silent.status === 503 && silent.why === "backend-silent" && silent.ok === false, "started with the backend away it says 503, backend-silent", say(silent));
      await wait(10_000);
      check((await health()).status === 503, "and goes on saying so");
    } finally {
      docker("unpause", BACKEND);
    }
    await backendIsBack();
    const well = await healthUntil(({ status }) => status === 200, 60_000);
    check(well.status === 200 && well.ok && well.after < 10, "with the backend there it says 200 within seconds", `${well.after.toFixed(1)} s after the backend first answered`);
    const { people, stored } = await classmates(browser, "health", ["ada", "ben"], { height: 1200 });
    const [ada, ben] = people;
    await editorInFront(ada.page).click();
    await ada.page.keyboard.press("Control+Home");
    await ada.page.keyboard.type("# it works\n", { delay: 40 });
    check(await until(ben.page, async () => (await textInFront(ben.page)).startsWith("# it works\n") && (await stored()).startsWith("# it works\n"), 20_000), "and what one types the other sees, and the file has");
  },

  fenced: async (browser) => {
    const { people, create } = await classmates(browser, "fenced", ["ada"], { height: 2000 });
    const [{ page }] = people;
    const notes = await create("notes.txt", "top\n");
    await show(page, "notes.txt");
    await wait(2000);
    await editorInFront(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("typed.\n", { delay: 40 });
    await wait(4000);
    /** What the backend answered every store of the document since `from`. */
    const stores = (from) =>
      execFileSync("sh", ["-c", `docker logs --since "$1" "$2" 2>&1`, "sh", from, BACKEND], { encoding: "utf8", maxBuffer: 1 << 26 })
        .split("\n")
        .flatMap((line) => line.match(new RegExp(`PUT '/internal/documents/${notes.entry}/[^']*' (\\d+)`))?.[1] ?? []);
    const seen = [];
    let expected = "top\ntyped.\n";
    let wrong;
    for (let round = 0; round < 24 && !(round >= 8 && seen.flat().includes("412")) && wrong === undefined; round++) {
      const from = new Date().toISOString();
      expected += `written ${round}.\n`;
      // The host stores some milliseconds after the write, and `docker pause` takes a while itself: so it is begun first.
      const pausing = spawn("docker", ["pause", BACKEND], { stdio: "ignore" });
      const isPaused = new Promise((resolve) => pausing.on("exit", resolve));
      await wait([0, 15, 30, 45, 60, 75, 90, 105][round % 8]);
      const written = notes.write((text) => `${text}written ${round}.\n`);
      await isPaused;
      try {
        docker("kill", HOST);
        docker("start", HOST);
        await wait(5000);
      } finally {
        docker("unpause", BACKEND);
      }
      await written;
      await until(page, async () => (await notes.stored()) === expected && (await textInFront(page)) === expected && storedDocument(notes.entry).waiting === 0, 40_000);
      await wait(1500);
      const [file, screen, { text, waiting }] = [await notes.stored(), await textInFront(page), storedDocument(notes.entry)];
      seen.push(stores(from));
      if (file !== expected || screen !== expected || text !== expected || waiting !== 0) wrong = `round ${round}: ${say({ file, screen, text, waiting })}`;
    }
    console.log(`        the answers to the stores of each round: ${say(seen)}`);
    check(wrong === undefined, `each of ${seen.length} writes is in the file, on the screen and in the stored document, once`, wrong);
    if (!seen.flat().includes("412")) console.log("        NOT SEEN: no store of a host that had died came after the next had loaded");
  },
};

for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(scenarios)) {
  console.log(`\n${name}`);
  const browser = await launch();
  try {
    await scenarios[name](browser);
  } catch (reason) {
    check(false, `${name} ran to its end`, String(reason?.stack ?? reason).split("\n").slice(0, 3).join(" ").slice(0, 400));
  } finally {
    await browser.close().catch(() => undefined);
    docker("start", BACKEND);
    docker("start", HOST);
    await backendIsBack();
  }
}
process.exit(finish());
