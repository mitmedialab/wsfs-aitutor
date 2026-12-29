/**
 * An older version is put back while two classmates type in the file. A third
 * does it, from the file's History. Afterwards the restored text is in the file
 * once and what it took back is gone, every line that the two typed since the
 * version the third had is there once, all screens and the stored document say
 * what the file does, and History shows the restore and, where the host was away,
 * the merged typing.
 *
 *   up     the documents' host is there
 *   late   a classmate's save is taken while the restore is on its way: it is
 *          refused, the dialog says so and stays, and pressed again it is made
 *   away   the host is stopped before the restore, and started 20 s after
 *
 * What `late` does on purpose can happen in the other two by chance, since two
 * people type. So the button is pressed again there too.
 *
 *   node e2e/browser/restore-while-typing.mjs
 *   ONLY=away DEV_ID=<id> node e2e/browser/restore-while-typing.mjs   # stops that stack's host
 *
 * Lines that were in the file as it was restored go with the rest, unless
 * somebody was in the middle of one: a line typed in stays whole
 * (`backend/wsfs/merge.py`).
 */
import { launch } from "./agent.mjs";
import { check, finish, openHistory, until } from "./collab.mjs";
import { classmates, container, docker, screen, storedDocument, typeOn, wait } from "./people.mjs";

const HOST = container("hocuspocus");
const OLD = "# title: the first\n# more of the first\n\n# ada starts\n\n# ben starts\n";
const NEW = OLD.replace("# title: the first\n# more of the first", "# title: another");
/** Why a write is refused whose file has a newer version than the one it was made from (`Refusal.ALREADY_WRITTEN`). */
const OUT_OF_DATE = "content was already updated";
const isRestore = (request) => request.method() === "POST" && request.url().endsWith("/transactions") && request.postDataJSON()?.origin === "restore";
/** Press Restore, and again each time a classmate was quicker, as the dialog leaves it to its reader. Answers the write that was taken. */
const putBack = async (page, version) => {
  for (let tries = 1; ; tries++) {
    const [answer] = await Promise.all([
      page.waitForResponse((response) => isRestore(response.request()), { timeout: 40_000 }),
      page.locator(`[data-region="version-pane"][data-transaction="${version}"] [data-region="restore"]`).click(),
    ]);
    const { rejected, reason } = await answer.json();
    if (rejected === false) return { ...answer.request().postDataJSON(), tries };
    if (reason !== OUT_OF_DATE || tries === 5) throw new Error(`the restore was refused, try ${tries}: ${answer.status()} ${reason}`);
    const said = page.locator('[data-region="history-failed"]');
    const isSaid = await until(page, async () => (await said.innerText({ timeout: 1000 })).includes(OUT_OF_DATE), 5000);
    check(isSaid, "a classmate's save was quicker than the restore, and the dialog says that it was not made");
    await wait(500);
  }
};

const play = async (name) => {
  console.log(`\n${name}`);
  if (name === "away" && process.env.DEV_ID === undefined) throw new Error("say which stack's host to stop: DEV_ID=<id>");
  const browser = await launch();
  let isDown = false;
  try {
    const { people, ask, entry, stored } = await classmates(browser, `restore-${name}`, ["ada", "ben", "cyd"], { isCuttable: false });
    const [ada, ben, cyd] = people;
    const editor = (page) => page.locator('[data-region="file"] .monaco-editor').first();
    const areAll = async (text) => {
      if ((await stored()) !== text) return false;
      for (const { page } of people) if ((await screen(page)) !== text) return false;
      return true;
    };
    for (const text of [OLD, NEW]) {
      await editor(ada.page).click();
      await ada.page.keyboard.press("Control+A");
      await ada.page.keyboard.insertText(text);
      if (!(await until(ada.page, () => areAll(text), 30_000))) throw new Error(`the file never said how it starts: ${JSON.stringify(await stored())}`);
      await wait(2500);
    }
    // Each has a place of their own to type in: ada after her line, ben at the end.
    await ada.page.keyboard.press("Control+Home");
    for (let down = 0; down < 3; down++) await ada.page.keyboard.press("ArrowDown");
    await editor(ben.page).click();
    await ben.page.keyboard.press("Control+End");
    let isOver = false;
    const typing = [ada, ben].map((person) => typeOn(person, () => isOver));
    let base;
    let restore;
    try {
      await wait(5000);
      // The version is looked for while they type, as anybody would.
      await openHistory(cyd.page);
      const rows = cyd.page.locator('[data-region="version"]');
      let old;
      for (let n = 0; n < (await rows.count()) && old === undefined; n++) {
        const transaction = await rows.nth(n).getAttribute("data-transaction");
        if ((await ask(`entries/${entry}/content?content=${transaction}`)).content === OLD) {
          old = transaction;
          await rows.nth(n).click();
        }
      }
      if (old === undefined) throw new Error("the first version is not in History");
      if (name === "away") {
        docker("stop", HOST);
        isDown = true;
        await wait(4000);
      }
      if (name === "late") {
        const head = async () => (await ask("initialize", { outbox: [] })).entries.find((one) => one.id === entry).content_version;
        let isHeld = false;
        await cyd.context.route(/\/transactions$/, async (route) => {
          if (!isHeld && isRestore(route.request())) {
            isHeld = true;
            const { content_version } = route.request().postDataJSON();
            await until(cyd.page, async () => (await head()) !== content_version, 20_000);
          }
          await route.continue();
        });
      }
      restore = await putBack(cyd.page, old);
      if (name === "late") check(restore.tries > 1, "a restore that comes late is refused, and made when it is asked for again", `try ${restore.tries}`);
      base = (await ask(`entries/${entry}/content?content=${restore.content_version}`)).content;
      if (isDown) {
        await wait(20_000);
        const kept = await ask(`entries/${entry}/content?content=${restore.transaction}`).catch((reason) => ({ content: String(reason) }));
        check(kept.content === OLD, "with the host away the restored text is a version all the same", kept.content === OLD ? "" : JSON.stringify(kept.content));
        docker("start", HOST);
        isDown = false;
      }
      await wait(8000);
    } finally {
      isOver = true;
      await Promise.all(typing);
    }
    const stopped = Date.now();

    /** What is wrong with a text: nothing, if the restored lines and what was typed since are there once. */
    const isIn = new Set(base.split("\n"));
    const wrongWith = (text) => {
      const lines = text.split("\n");
      const count = (row) => lines.filter((line) => line === row).length;
      const wrong = [];
      for (const row of OLD.split("\n").filter(Boolean)) if (count(row) !== 1) wrong.push(`${row} is there ${count(row)} times`);
      if (count("# title: another") > 0) wrong.push("what the restore took back is there");
      for (const { rows } of [ada, ben])
        for (const row of rows) {
          if (count(row) > 1) wrong.push(`${row} is there ${count(row)} times`);
          if (count(row) === 0 && !isIn.has(row)) wrong.push(`${row} is gone`);
          if (count(row) === 1 && isIn.has(row) && !isEdge(row)) wrong.push(`${row} was in the file that was restored, and is still there`);
        }
      const known = new Set(["", ...OLD.split("\n"), ...ada.rows, ...ben.rows]);
      wrong.push(...lines.filter((line) => !known.has(line)).map((line) => `nobody typed ${line}`));
      return wrong.slice(0, 6).join("; ");
    };
    /** The last whole line of each in the version that was restored: the caret was at its end, or in the empty line after. */
    const isEdge = (row) => [ada, ben].some(({ rows }) => rows.findLast((one) => isIn.has(one)) === row);
    const since = [ada, ben].map(({ rows }) => rows.filter((row) => !isIn.has(row)).length);
    const isRight = await until(ada.page, async () => {
      const text = await stored();
      return wrongWith(text) === "" && (await areAll(text));
    }, 60_000);
    const file = await stored();
    check(wrongWith(file) === "", `the restored text and all ${since.join(" + ")} lines typed since are in the file, once`, wrongWith(file) || `${((Date.now() - stopped) / 1000).toFixed(1)} s after the last key at most`);
    if (wrongWith(file) !== "") console.log(`        the file: ${JSON.stringify(file)}\n        restored over: ${JSON.stringify(base)}`);
    for (const { page, name } of people) check((await screen(page)) === file, `${name}'s screen says what the file does`, isRight ? "" : JSON.stringify(await screen(page)));
    const isStored = await until(ada.page, async () => {
      const { text, waiting } = storedDocument(entry);
      return text === (await stored()) && waiting === 0;
    }, 60_000);
    check(isStored, "and so does the stored document", isStored ? "" : `${storedDocument(entry).waiting} updates waiting`);

    const { versions } = await ask(`entries/${entry}/history?limit=100`);
    const at = versions.findIndex(({ transaction }) => transaction === restore.transaction);
    check(versions[at]?.origin === "restore", "History has the restore", JSON.stringify(versions[at]));
    // Whoever types next saves what the host merged, so nothing is left for a version of the host's own; not so where it was away.
    const needsMerge = name === "away";
    const later = versions.slice(0, Math.max(at, 0)).map(({ origin }) => origin);
    check(needsMerge ? later.includes("merge") : later.length > 0, needsMerge ? "and after it a merge" : "and after it a version with what was typed", JSON.stringify(versions.map(({ origin }) => origin)));
    await openHistory(cyd.page);
    const words = await cyd.page.locator('[data-region="version"] [data-region="origin"]').allInnerTexts();
    check(["put back", ...(needsMerge ? ["merged typing"] : [])].every((word) => words.some((one) => one.includes(word))), `which the dialog calls put back${needsMerge ? ", and merged typing" : ""}`, JSON.stringify(words));
    await cyd.page.keyboard.press("Escape");
    for (const person of people) await person.reopen();
    await wait(3000);
    for (const { page, name } of people) check((await screen(page)) === file, `and ${name}'s still does after a reload`, (await screen(page)) === file ? "" : JSON.stringify(await screen(page)));
    check((await stored()) === file, "as does the file");
  } catch (reason) {
    check(false, `${name} ran to its end`, String(reason).split("\n")[0]);
  } finally {
    await browser.close();
    if (isDown) docker("start", HOST);
  }
};

for (const name of process.env.ONLY?.split(",").filter(Boolean) ?? ["up", "late", "away"]) await play(name);
process.exit(finish());
