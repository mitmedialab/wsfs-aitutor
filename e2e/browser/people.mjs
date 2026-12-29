/**
 * Several people in one workspace, each with a browser profile of their own
 * and their ways out in the script's hands: what `service-away.mjs`,
 * `host-away.mjs`, `snapshots-exact.mjs` and `save-cost.mjs` share.
 *
 * The first person's workspace is everybody's: the others follow the link they
 * share, as classmates do.
 */
import { execFileSync } from "node:child_process";
import * as Y from "../../frontend/node_modules/yjs/dist/yjs.mjs";
import { APP, enroll, openFile } from "./agent.mjs";
import { until } from "./collab.mjs";
import { openWorkspace, treeShown } from "./lib.mjs";

export { Y };
export const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const FILE = "main.py";
const ACTIVITY = "week-1-python";
/** The browser's socket to the documents' host. Not `/backend/collaboration/token`, which is a request. */
export const SERVICE = /^wss?:\/\/[^/]+\/collaboration(\?|$)/;
const BACKEND = /\/backend\//;

/**
 * A page's ways out, each to be cut and put back. `cut.service`: "closed"
 * drops the sockets and refuses new ones, "silent" swallows what they carry.
 */
export const ways = async (context) => {
  const cut = { service: "", backend: false };
  const sockets = new Set();
  const refused = [];
  await context.routeWebSocket(SERVICE, (page) => {
    if (cut.service === "closed") {
      refused.push(Date.now());
      return void page.close({ code: 1001 });
    }
    const server = page.connectToServer();
    sockets.add([page, server]);
    page.onMessage((message) => cut.service || server.send(message));
    server.onMessage((message) => cut.service || page.send(message));
  });
  await context.route(BACKEND, (route) => (cut.backend ? route.abort("connectionfailed") : route.fallback()));
  return {
    /** When a socket was refused. */
    refused,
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

/** A transaction's id: the time, and then anything (UUID version 7). */
const mint = () => Date.now().toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2") + crypto.randomUUID().slice(13).replace(/^-4/, "-7");

/** The link the Share button hands out, read off the popover it opens. */
const shareLink = async (page) => {
  await page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  const box = page.locator("input[readonly], input[value*='user=']");
  let link;
  await until(page, async () => (link = await box.evaluateAll((all) => all.map((one) => one.value).find((value) => value.includes("user=")))) !== undefined, 15_000);
  await page.keyboard.press("Escape");
  if (!link) throw new Error("no share link found");
  return link;
};

/** What the file's editor shows, every line of it. The window has to be tall enough for all of the file. */
export const screen = (page) =>
  page.evaluate(() =>
    [...document.querySelector('[data-region="file"] .monaco-editor .view-lines').querySelectorAll(":scope > .view-line")]
      .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
      .map((line) => line.textContent)
      .join("\n")
      .replace(/\u00a0/g, " "),
  );

/** From here on, everything the file's editor shows, as it is drawn, in `window.__shown`. */
const watchScreen = (page) =>
  page.evaluate(() => {
    const lines = document.querySelector('[data-region="file"] .monaco-editor .view-lines');
    const shown = (window.__shown = []);
    const note = () => {
      const text = [...lines.querySelectorAll(":scope > .view-line")]
        .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
        .map((line) => line.textContent)
        .join("\n")
        .replace(/\u00a0/g, " ");
      if (shown.at(-1)?.text !== text) shown.push({ t: Date.now(), text });
    };
    note();
    new MutationObserver(note).observe(lines, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["style"] });
  });

/** Open the file, with whatever it says by then drawn. */
export const openTheFile = async (page) => {
  await openFile(page, FILE);
  await page.locator('[data-region="file"] .monaco-editor .view-lines').first().waitFor({ timeout: 40_000 });
};

/**
 * `names`, each signed in, enrolled and with the first one's file open. With
 * `isCuttable`, each has a `network` (`ways`); vite's own socket is held open,
 * or a page would reload by itself after a cut. With `isRecorded`, each page
 * keeps all it showed and every update of its document. `prepare` is given each
 * context before a page is opened in it. `sent` has every
 * transaction a page asked for, by its id.
 */
export const classmates = async (browser, prefix, names, { isCuttable = true, isRecorded = false, height = 2600, prepare = undefined } = {}) => {
  const run = Date.now().toString(36);
  const people = [];
  let link = `/app/?activity=${ACTIVITY}`;
  for (const name of names) {
    const email = `${prefix}-${name}-${run}@example.edu`;
    const context = await browser.newContext({ viewport: { width: 1500, height }, ignoreHTTPSErrors: true });
    if (isRecorded) await context.addInitScript(() => (window.__record = true));
    const network = isCuttable ? await ways(context) : undefined;
    await prepare?.(context);
    if (isCuttable) await context.routeWebSocket(/localhost:5173\/\?token/, () => {});
    const person = { name, email, context, network, sent: new Map(), errors: [] };
    const page = (person.page = await context.newPage());
    page.on("pageerror", (error) => {
      person.errors.push(`${name}, ${person.during ?? "at the start"}: ${error.message}`);
      if (process.env.STACKS) console.log(`        ${name}, ${person.during}: ${error.stack}`);
    });
    page.on("request", (request) => {
      const at = request.url().match(/\/workspaces\/([^/]+)\/(transactions|initialize)$/);
      if (!at) return;
      person.workspace = at[1];
      person.authorization = request.headers().authorization ?? person.authorization;
      const body = JSON.parse(request.postData() ?? "{}");
      for (const one of at[2] === "initialize" ? (body.outbox ?? []) : [body]) if (one.transaction) person.sent.set(one.transaction, one);
    });
    await page.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2F`, { waitUntil: "domcontentloaded", timeout: 90_000 });
    enroll(email);
    await openWorkspace(page, link);
    if (people.length === 0) link = await shareLink(page);
    person.reopen = async () => {
      const opening = { waitUntil: "domcontentloaded", timeout: 90_000 };
      // As a page reloads there are two of it for a moment, which a machine that is short of memory has no room for.
      if (process.env.LIGHT) {
        const address = page.url();
        await page.goto("about:blank");
        await page.goto(address, opening);
      } else await page.reload(opening);
      await treeShown(page);
      await openTheFile(page);
    };
    await openTheFile(page);
    if (isRecorded) await watchScreen(page);
    people.push(person);
  }

  /** Asked by this script and not by a page, so that nobody's cut is in the way. */
  const ask = async (path, body, person = people[0]) => {
    const answer = await fetch(`${APP}/backend/wsfs/workspaces/${person.workspace}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: person.authorization, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!answer.ok) throw new Error(`${path}: ${answer.status} ${(await answer.text()).slice(0, 200)}`);
    return answer.json();
  };
  const entry = (await ask("initialize", { outbox: [] })).entries.find((one) => one.name === FILE).id;
  /** What the server has for a file, and a way to write it. */
  const about = (entry) => {
    const stored = async () => (await ask(`entries/${entry}/content`)).content ?? "";
    /**
     * Write the file whole, from outside its document, as an upload does: `change`
     * is given what the file says now. Somebody may have saved between the two, and
     * then the write is refused, so it is read and written again.
     */
    const write = async (change) => {
      for (let tries = 1; ; tries++) {
        const { content_version } = (await ask("initialize", { outbox: [] })).entries.find((one) => one.id === entry);
        const { content } = await ask(`entries/${entry}/content?content=${content_version}`);
        try {
          return void (await ask("transactions", { op: "write", transaction: mint(), id: entry, content_version, content: { type: "text", content: change(content ?? "") } }));
        } catch (reason) {
          if (tries === 20 || !reason.message.includes(": 409 ")) throw reason;
        }
      }
    };
    return { entry, stored, write };
  };
  /** Make a text file, the way an upload does. */
  const create = async (name, content) => {
    const id = mint();
    await ask("transactions", { op: "create", transaction: mint(), id, type: "file", name, parent: null, content: { type: "text", content } });
    return about(id);
  };
  return { people, ask, create, ...about(entry) };
};

const instance = process.env.DEV_ID ?? "";
/** A container of this stack's. */
export const container = (which) => `wsfs-aitutor-${which}${instance && `-${instance}`}`;
export const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** What the backend has of the file's document: what it says, and how many updates wait for the host to take them in. */
export const storedDocument = (entry) => {
  const query = (sql) => docker("exec", container("db"), "psql", "-U", "postgres", "-d", "postgres", "-Atc", sql).trim();
  const state = query(`SELECT encode(state, 'base64') FROM wsfs_documents WHERE entry_id = '${entry}' AND state IS NOT NULL ORDER BY revision DESC LIMIT 1`);
  const doc = new Y.Doc();
  if (state) Y.applyUpdate(doc, Buffer.from(state, "base64"));
  return { text: state ? doc.getText("content").toString() : undefined, waiting: Number(query(`SELECT count(*) FROM wsfs_document_updates WHERE entry_id = '${entry}'`)) };
};

/** Of the file in front, where several are open. */
const inFront = (page, what) => page.locator(`[data-region="file"]:visible ${what}`).first();
export const editorInFront = (page) => inFront(page, ".monaco-editor");
export const textInFront = (page) =>
  inFront(page, ".monaco-editor .view-lines").evaluate((lines) =>
    [...lines.querySelectorAll(":scope > .view-line")]
      .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
      .map((line) => line.textContent)
      .join("\n")
      .replace(/\u00a0/g, " "),
  );
/** Open a file from the tree, or bring it to the front. */
export const show = async (page, name) => {
  await page.getByRole("treeitem", { name, exact: true }).click({ timeout: 30_000 });
  await page.locator(`[role="treeitem"][aria-label="${name}"][aria-selected="true"]`).waitFor({ timeout: 10_000 });
  await inFront(page, ".monaco-editor .view-lines").waitFor({ timeout: 40_000 });
};
/** Keep what the file in front says and what its toolbar says of it, whenever either changes, in `window.__told`. */
export const noteWhatIsTold = (page) =>
  page.evaluate(() => {
    const told = (window.__told = []);
    clearInterval(window.__telling);
    window.__telling = setInterval(() => {
      const file = [...document.querySelectorAll('[data-region="file"]')].find((one) => one.checkVisibility() && one.getBoundingClientRect().width > 0);
      const lines = file?.querySelector(".monaco-editor .view-lines");
      if (!lines) return;
      const text = [...lines.querySelectorAll(":scope > .view-line")]
        .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
        .map((line) => line.textContent)
        .join("\n")
        .replace(/\u00a0/g, " ");
      const label = file.querySelector("[data-sync]")?.dataset.sync;
      const last = told.at(-1);
      if (last?.text !== text || last.label !== label) told.push({ t: Date.now(), label, text });
    }, 40);
  });

/** What the documents' host answers at `/health`: its status, and what it says. */
export const health = async () => {
  const port = docker("port", container("hocuspocus"), "1234").trim().split("\n")[0]?.split(":").at(-1);
  const answer = await fetch(`http://127.0.0.1:${port}/health`);
  return { status: answer.status, ...(await answer.json()) };
};
/** Asks until `is`, for `most` ms. Answers the last thing said, and after how many seconds. */
export const healthUntil = async (is, most) => {
  const began = Date.now();
  for (;;) {
    const said = await health().catch((reason) => ({ status: 0, why: String(reason) }));
    const after = (Date.now() - began) / 1000;
    if (is(said) || after * 1000 > most) return { ...said, after };
    await wait(250);
  }
};

/**
 * Another tab of somebody's, on the workspace at `address`. No file is opened in it.
 * Docker changes the machine's network as a container starts, and Chrome then gives
 * up what it is loading (ERR_NETWORK_CHANGED): so this waits first, and loads again.
 */
export const visit = async (person, address) => {
  const page = await person.context.newPage();
  page.on("request", (request) => /\/workspaces\/[^/]+\/initialize$/.test(request.url()) && (person.authorization = request.headers().authorization ?? person.authorization));
  let said = [];
  page.on("console", (message) => ["error", "warning"].includes(message.type()) && said.push(message.text().slice(0, 200)));
  page.on("pageerror", (error) => said.push(String(error).slice(0, 200)));
  await wait(5000);
  for (let tries = 1; ; tries++) {
    await page.goto(address, { waitUntil: "domcontentloaded", timeout: 90_000 });
    const isShown = page.waitForFunction(() => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0, undefined, { timeout: 60_000 });
    if (await isShown.then(() => true, () => false)) return page;
    const text = await Promise.race([page.evaluate(() => document.body.innerText.replace(/\s+/g, " ").slice(0, 300)), wait(5000)]).catch(String);
    if (tries === 3 || !said.some((one) => one.includes("ERR_NETWORK_CHANGED"))) throw new Error(`no files are shown at ${page.url()}: ${JSON.stringify(text ?? "no answer")}; ${JSON.stringify(said.slice(-6))}`);
    said = [];
  }
};

/** Whether the backend answers, whatever it says. */
const isBackendUp = async () => ((await fetch(`${APP}/backend/dev/login`).catch(() => undefined))?.status ?? 500) < 500;
export const backendIsBack = async () => {
  for (const end = Date.now() + 120_000; Date.now() < end; await wait(500)) if (await isBackendUp()) return;
  throw new Error("the backend is not back after two minutes");
};

/** Types line after line where the caret is, until told to stop. Comments: Enter accepts no suggestion there. */
export const typeOn = (person, isOver) => {
  person.rows = [];
  return (async () => {
    while (!isOver()) {
      const row = `# ${person.name}${person.rows.length} says so`;
      person.rows.push(row);
      await person.page.keyboard.type(`${row}\n`, { delay: 70 });
      await person.page.waitForTimeout(Math.random() < 0.25 ? 1500 : 150);
    }
  })();
};

/** What is wrong with a text, as far as each person's lines go: nothing, if each is there once and in order. `others` are lines that nobody typed. */
export const wrongWith = (text, people, others = []) => {
  const all = (text ?? "").split("\n");
  const wrong = people.flatMap(({ name, rows }) => {
    const got = all.filter((row) => row.startsWith(`# ${name}`) && !row.endsWith("starts"));
    if (JSON.stringify(got) === JSON.stringify(rows)) return [];
    const missing = rows.filter((row) => !got.includes(row));
    const twice = rows.filter((row) => got.filter((one) => one === row).length > 1);
    return [`${name}: ${got.length} of ${rows.length} lines; missing ${JSON.stringify(missing.slice(0, 5))}, twice ${JSON.stringify(twice.slice(0, 5))}`];
  });
  const known = new Set(["", ...others, ...people.flatMap(({ name, rows }) => [`# ${name} starts`, ...rows])]);
  const strange = all.filter((row) => !known.has(row));
  return [...wrong, ...(strange.length ? [`lines nobody typed: ${JSON.stringify(strange.slice(0, 5))}`] : [])].join("; ");
};
