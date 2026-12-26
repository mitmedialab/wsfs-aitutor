/**
 * Does typing survive the collaboration service going away, a tab that closes
 * right after a key, and a big file? Under `y-sweet` and `liveblocks`, whose
 * rooms the browser joins directly.
 *
 *   closing   type, and close the tab 0, 60 and 150 ms after the last key: a
 *             fresh browser has every line, once
 *   cut       the browser loses the service, then the backend too, types
 *             through both, gets the backend back, then the service, and
 *             reloads. Typing done without the service is saved meanwhile
 *   pause     the browser loses both, types, stops, and gets the backend back
 *             ten seconds before the service: the backend must have been given
 *             the document with the save, or it fills the room from the text,
 *             and everything typed is there twice
 *   silent    the connection stays open and carries nothing, as on a bad
 *             network; what is typed is saved all the same
 *   elsewhere the service is away for one browser, which types and closes;
 *             another opens the file, types, and the first comes back
 *   big       files of 1 and 5 MB open, are typed in, and are stored
 *
 *   node e2e/browser/service-away.mjs
 *   ONLY=closing,cut node e2e/browser/service-away.mjs
 *
 * Expects the app on :5173 (`./dev.sh`); each scenario enrolls a user.
 */
import { APP, editorText, enter, launch, newContext, openFile } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const FILE = "main.py";
const ACTIVITY = "week-1-python";
const SERVICE = /liveblocks\.io|:8002|\/d\/[^/]+\/ws/;
const BACKEND = /\/backend\//;

/**
 * A page's ways out, each to be cut and put back. `cut.service`: "closed"
 * drops the sockets and refuses new ones, "silent" swallows what they carry.
 */
const ways = async (context) => {
  const cut = { service: "", backend: false };
  const sockets = new Set();
  await context.routeWebSocket(SERVICE, (page) => {
    if (cut.service === "closed") return void page.close({ code: 1001 });
    const server = page.connectToServer();
    sockets.add([page, server]);
    page.onMessage((message) => cut.service || server.send(message));
    server.onMessage((message) => cut.service || page.send(message));
  });
  await context.route(BACKEND, (route) => (cut.backend ? route.abort("connectionfailed") : route.fallback()));
  return {
    service: (how) => {
      cut.service = how;
      if (how === "silent") return;
      // Whatever was swallowed is gone: a socket that carried nothing is of no use after.
      for (const [page, server] of sockets) {
        void page.close({ code: 1001 }).catch(() => undefined);
        void server.close().catch(() => undefined);
      }
      sockets.clear();
    },
    backend: (is) => (cut.backend = is),
  };
};

const focus = (page) => page.locator(".monaco-editor").last().click();
const clear = async (page) => {
  await focus(page);
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
};
const type = async (page, rows, delay = 20) => {
  for (const row of rows) {
    await page.keyboard.type(row, { delay });
    await page.keyboard.press("Enter");
  }
};
/** Comments: in code, Enter can accept what the editor suggests (`WORD` of tkinter's, for "words"). */
const lines = (tag, n) => Array.from({ length: n }, (_, i) => `# ${tag}${i} some words`);
const rowsOf = (text) => (text ?? "").split("\n").filter(Boolean);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const differs = (got, expected) =>
  same(got, expected) ? "" : `${got.length} lines for ${expected.length}: ${JSON.stringify(got).slice(0, 300)}`;

const opened = async (page) => {
  await openFile(page, FILE);
  await page.waitForTimeout(3000);
  return page;
};

/** What the file says to a browser that has never seen it. */
const elsewhere = async ({ browser, email }) => {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, { waitUntil: "domcontentloaded" });
  await page.close();
  const fresh = await opened(await enter(context, { email, activity: ACTIVITY }));
  const rows = rowsOf(await editorText(fresh));
  return { rows, page: fresh, context };
};

const scenarios = {
  closing: async (browser) => {
    const user = await session("closing", { tabs: 1, browser });
    let page = user.pages[0];
    const expected = [];
    await opened(page);
    await clear(page);
    for (const wait of [0, 60, 150]) {
      const rows = lines(`w${wait}-`, 3);
      await focus(page);
      await page.keyboard.press("Control+End");
      await type(page, rows);
      if (wait) await page.waitForTimeout(wait);
      await page.close();
      expected.push(...rows);
      const { rows: got, context } = await elsewhere(user);
      check(same(got, expected), `closed ${wait} ms after the last key: another browser has every line once`, differs(got, expected));
      await context.close();
      page = await opened(await enter(user.context, { email: user.email, activity: ACTIVITY }));
      const back = rowsOf(await editorText(page));
      check(same(back, expected), `and so has this one, back again`, differs(back, expected));
    }
  },

  big: async (browser) => {
    const { pages, create, stored, open } = await session("big", { tabs: 2, browser });
    const [a, b] = pages;
    for (const mb of [1, 5]) {
      const name = `big${mb}.txt`;
      const body = "nine char\n".repeat(mb * 100_000);
      check((await create(name, body)) === 200, `a file of ${mb} MB is made`);
      const started = Date.now();
      await Promise.all([open(a, name), open(b, name)]);
      await a.waitForTimeout(6000);
      await focus(a);
      await a.keyboard.press("Control+Home");
      await a.keyboard.type("typed at the top ", { delay: 30 });
      const saved = await until(a, async () => (await stored(name))?.startsWith("typed at the top nine"), 40_000);
      check(saved, `${mb} MB: what is typed is stored`, `${Date.now() - started} ms from opening`);
      check((await stored(name))?.length === body.length + 17, `${mb} MB: and the rest is as it was`);
      const heard = await until(b, async () => (await editorText(b)).startsWith("typed at the top nine"), 20_000);
      check(heard, `${mb} MB: the other tab has it`);
    }
  },
};

/** A signed-in person whose page has its ways out in our hands from the start. */
const cuttable = async (prefix, browser) => {
  const user = await session(prefix, { tabs: 1, browser });
  await user.pages[0].close();
  const network = await ways(user.context);
  const page = await opened(await enter(user.context, { email: user.email, activity: ACTIVITY }));
  await clear(page);
  // Read by a browser of its own: this one's requests are cut.
  const reader = await newContext(browser);
  const first = await reader.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(user.email)}&route=%2Fapp%2F`, { waitUntil: "domcontentloaded" });
  await first.close();
  let seen;
  await reader.route(/\/workspaces\/[^/]+\/initialize$/, (route) => {
    seen = { url: route.request().url(), authorization: route.request().headers().authorization };
    return route.continue();
  });
  const helper = await enter(reader, { email: user.email, activity: ACTIVITY });
  const stored = () =>
    helper.evaluate(
      async ({ url, authorization, name }) => {
        const headers = { authorization, "content-type": "application/json" };
        const tree = await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ outbox: [] }) })).json();
        const entry = tree.entries.find((one) => one.name === name);
        const held = await (await fetch(url.replace(/initialize$/, `entries/${entry.id}/content`), { headers })).json();
        return held.content ?? "";
      },
      { ...seen, name: FILE },
    );
  const has = (rows, within = 15_000) => until(helper, async () => same(rowsOf(await stored()), rows), within);
  return { ...user, page, network, has, stored: async () => rowsOf(await stored()), helper };
};

scenarios.cut = async (browser) => {
  const user = await cuttable("cut", browser);
  const { page, network, has, stored } = user;
  const [with_, without, alone, back, after] = ["with", "noservice", "nothing", "backend", "all"].map((tag) => lines(`${tag}-`, 3));
  await type(page, with_);
  check(await has(with_), "with everything there, what is typed is stored");
  network.service("closed");
  await type(page, without);
  check(await has([...with_, ...without], 20_000), "without the service it is stored too", differs(await stored(), [...with_, ...without]));
  network.backend(true);
  await type(page, alone);
  await page.waitForTimeout(3000);
  network.backend(false);
  await type(page, back);
  const four = [...with_, ...without, ...alone, ...back];
  check(await has(four, 45_000), "typing done without both is stored once the backend is back", differs(await stored(), four));
  network.service("");
  await type(page, after);
  const all = [...four, ...after];
  check(await has(all, 45_000), "and all of it once the service is", differs(await stored(), all));
  await page.waitForTimeout(4000);
  check(same(rowsOf(await editorText(page)), all), "the editor says each line once", differs(rowsOf(await editorText(page)), all));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2500);
  await opened(page);
  await page.waitForTimeout(3000);
  check(same(rowsOf(await editorText(page)), all), "and so after a reload", differs(rowsOf(await editorText(page)), all));
  const { rows } = await elsewhere(user);
  check(same(rows, all), "and in another browser", differs(rows, all));
};

scenarios.pause = async (browser) => {
  const user = await cuttable("pause", browser);
  const { page, network, has, stored } = user;
  const [before, alone] = ["before", "alone"].map((tag) => lines(`${tag}-`, 3));
  await type(page, before);
  check(await has(before), "what is typed is stored");
  await page.waitForTimeout(6000); // and the backend has its copy of the room
  network.service("closed");
  network.backend(true);
  await type(page, alone);
  await page.waitForTimeout(6000);
  network.backend(false);
  const all = [...before, ...alone];
  check(await has(all, 45_000), "typing done without both is stored once the backend is back", differs(await stored(), all));
  await page.waitForTimeout(10_000);
  network.service("");
  await page.waitForTimeout(8000);
  check(same(rowsOf(await editorText(page)), all), "the service is back later: the editor says each line once", differs(rowsOf(await editorText(page)), all));
  const { rows } = await elsewhere(user);
  check(same(rows, all), "and so does another browser", differs(rows, all));
};

scenarios.silent = async (browser) => {
  const user = await cuttable("silent", browser);
  const { page, network, has, stored } = user;
  const [before, during, after] = ["before", "during", "after"].map((tag) => lines(`${tag}-`, 3));
  await type(page, before);
  check(await has(before), "what is typed is stored");
  network.service("silent");
  await type(page, during);
  const started = Date.now();
  const saved = await has([...before, ...during], 45_000);
  check(saved, "with a connection that carries nothing it is stored too", saved ? `after ${Date.now() - started} ms` : differs(await stored(), [...before, ...during]));
  network.service("");
  await type(page, after);
  const all = [...before, ...during, ...after];
  check(await has(all, 45_000), "and what comes after", differs(await stored(), all));
  await page.waitForTimeout(3000);
  check(same(rowsOf(await editorText(page)), all), "the editor says each line once", differs(rowsOf(await editorText(page)), all));
  const { rows } = await elsewhere(user);
  check(same(rows, all), "and so does another browser", differs(rows, all));
};

scenarios.elsewhere = async (browser) => {
  const user = await cuttable("elsewhere", browser);
  const { page, network, has } = user;
  const [first, alone, theirs] = ["first", "alone", "theirs"].map((tag) => lines(`${tag}-`, 3));
  await type(page, first);
  check(await has(first), "what is typed is stored");
  network.service("closed");
  await type(page, alone);
  await page.close();
  const other = await elsewhere(user);
  const both = [...first, ...alone];
  check(same(other.rows, both), "a tab without the service typed and closed: another browser has it all", differs(other.rows, both));
  await focus(other.page);
  await other.page.keyboard.press("Control+End");
  await type(other.page, theirs);
  const all = [...both, ...theirs];
  check(await has(all), "which types on, and is stored");
  network.service("");
  const again = await opened(await enter(user.context, { email: user.email, activity: ACTIVITY }));
  await again.waitForTimeout(4000);
  check(same(rowsOf(await editorText(again)), all), "the first comes back with its copy, and each line is there once", differs(rowsOf(await editorText(again)), all));
  check(same(rowsOf(await editorText(other.page)), all), "in the other too", differs(rowsOf(await editorText(other.page)), all));
};

const only = process.env.ONLY?.split(",").filter(Boolean) ?? Object.keys(scenarios);
await Promise.all(
  only.map(async (name) => {
    const browser = await launch();
    try {
      await scenarios[name](browser);
    } catch (reason) {
      check(false, `${name} ran to its end`, String(reason).split("\n")[0]);
    } finally {
      await browser.close();
    }
  }),
);
process.exit(finish());
