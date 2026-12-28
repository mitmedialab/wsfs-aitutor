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
 * keeps all it showed and every update of its document. `sent` has every
 * transaction a page asked for, by its id.
 */
export const classmates = async (browser, prefix, names, { isCuttable = true, isRecorded = false, height = 2600 } = {}) => {
  const run = Date.now().toString(36);
  const people = [];
  let link = `/app/?activity=${ACTIVITY}`;
  for (const name of names) {
    const email = `${prefix}-${name}-${run}@example.edu`;
    const context = await browser.newContext({ viewport: { width: 1500, height }, ignoreHTTPSErrors: true });
    if (isRecorded) await context.addInitScript(() => (window.__record = true));
    const network = isCuttable ? await ways(context) : undefined;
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
      await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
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
  const stored = async () => (await ask(`entries/${entry}/content`)).content ?? "";
  return { people, ask, entry, stored };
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
