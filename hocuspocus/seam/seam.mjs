/**
 * The real backend and this service together, with no browser and no Docker:
 * pages that are the provider browsers join with, saves as a page sends them,
 * writes from outside, and both killed at random and started again.
 *
 *   node seam/seam.mjs            # from hocuspocus/, after `npm ci`
 *
 * It needs `poetry` (the backend's Python) and a Postgres it may make a
 * database in: SEAM_DB_HOST (127.0.0.1:5432), SEAM_DB_USER and
 * SEAM_DB_PASSWORD (postgres). SEAM_PYTHON names a Python to use in place of
 * `poetry run python`. SEAM_SEED (1) and SEAM_ROUNDS (3) say which afternoons.
 *
 * It fails, with what was wrong, unless at the end of every round:
 *   - every word typed or written is in the file once, on every screen too;
 *   - every save's text reads back to the letter by its id, to whoever made it;
 *   - every version this service said a page has (`includes`) was in that
 *     page's document when it was said;
 *   - a version has no author exactly when this service made it;
 *   - nothing waits, and the file is owed nothing.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, openSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import * as Y from "yjs";

const HERE = import.meta.dirname;
const BACKEND = join(HERE, "../../backend");
const SECRET = "made up for the seam run";
const LOGS = mkdtempSync(join(tmpdir(), "seam-"));

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what, is, ms = 15_000) => {
  for (const endsAt = Date.now() + ms; !(await is()); await wait(25)) if (Date.now() > endsAt) throw new Error(`never: ${what}`);
};
const freePort = () =>
  new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
/** An id that sorts by when it was made, as the backend wants a transaction's and an entry's. */
const makeId = () => {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(), 0, 6);
  bytes[6] = 0x70 | (bytes[6] & 15);
  bytes[8] = 0x80 | (bytes[8] & 63);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

const [backendPort, hostPort] = [await freePort(), await freePort()];
const API = `http://127.0.0.1:${backendPort}`;
const HOST = `http://127.0.0.1:${hostPort}`;

const running = new Set();
process.on("exit", () => running.forEach((one) => one.kill("SIGKILL")));
const start = (name, command, args, options) => {
  const log = openSync(join(LOGS, `${name}.log`), "a");
  const child = spawn(command, args, { ...options, stdio: ["ignore", log, log] });
  running.add(child);
  child.once("exit", () => running.delete(child));
  return child;
};
const kill = (child) =>
  new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill("SIGKILL");
  });

const startBackend = async (...args) => {
  const [command, ...first] = process.env.SEAM_PYTHON ? [process.env.SEAM_PYTHON] : ["poetry", "run", "python"];
  const env = { ...process.env, SEAM_SECRET: SECRET, SEAM_HOST_URL: HOST, SEAM_BACKEND_PORT: String(backendPort) };
  const child = start("backend", command, [...first, join(HERE, "backend.py"), ...args], { cwd: BACKEND, env });
  await until("the backend answers", () => fetch(`${API}/seam/who`).then((answer) => answer.ok, () => false), 90_000);
  return child;
};
const startHost = async () => {
  const env = { ...process.env, PORT: String(hostPort), HOCUSPOCUS_SECRET: SECRET, BACKEND_URL: API };
  const child = start("host", "node", [join(HERE, "../src/main.ts")], { cwd: join(HERE, ".."), env });
  await until("this service answers", () => fetch(`${HOST}/health`).then(() => true, () => false), 20_000);
  return child;
};

const sql = async (query) => {
  const answer = await fetch(`${API}/seam/sql`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query }) });
  if (!answer.ok) throw new Error(await answer.text());
  return answer.json();
};

/** One file of text in the made-up workspace, asked for as a page asks. */
class File {
  constructor(people) {
    this.people = people;
    this.path = `${API}/wsfs/workspaces/${people.workspace}`;
  }
  headers(user) {
    return { authorization: `Bearer ${this.people[user]}`, "content-type": "application/json" };
  }
  async send(body, user = "ada") {
    const answer = await fetch(`${this.path}/transactions`, { method: "POST", headers: this.headers(user), body: JSON.stringify(body) });
    return { status: answer.status, said: await answer.json() };
  }
  async create(text) {
    this.id = makeId();
    this.document = makeId();
    const content = { type: "text", content: text };
    const { status, said } = await this.send({ op: "create", transaction: this.document, id: this.id, type: "file", name: `${randomUUID()}.py`, content });
    if (status !== 200) throw new Error(`create: ${JSON.stringify(said)}`);
    this.room = `${this.id}-${this.document}`;
    return this;
  }
  async head() {
    return (await sql(`select content_version from wsfs_heads where entry_id='${this.id}'`))[0][0];
  }
  /**
   * What the file says, or said as the version or save of that id, as `user`
   * reads it. Undefined if that can't be read. A save that was kept beside the
   * file reads only to whoever made it, so a save is read back as its author.
   */
  async text(version, user = "ada") {
    const answer = await fetch(`${this.path}/entries/${this.id}/content${version ? `?content=${version}` : ""}`, { headers: this.headers(user) });
    return answer.ok ? (await answer.json()).content : undefined;
  }
  /** A write of the whole file from outside any page. */
  write(text, over) {
    return this.send({ op: "write", transaction: makeId(), id: this.id, content_version: over, content: { type: "text", content: text } });
  }
  /** Whether nothing waits for its document and the file is owed nothing. */
  async isSettled() {
    const [[owed]] = await sql(`select owed_since is not null from wsfs_documents where entry_id='${this.id}'`);
    const waiting = await sql(`select key from wsfs_document_updates where entry_id='${this.id}'`);
    return owed === "False" && waiting.length === 0;
  }
  versions() {
    return sql(`select id, origin, user_id from wsfs_text_content where entry_id='${this.id}' order by position`);
  }

  /** A page with the file open: the provider a browser has, and the saves it sends. */
  async join(user) {
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${hostPort}`, delay: 100, maxDelay: 300, minDelay: 0, jitter: false });
    const token = async () => (await (await fetch(`${API}/collaboration/token?room=${this.room}`, { headers: this.headers(user) })).json()).token;
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: this.room,
      document: doc,
      token,
      // The provider doesn't ask again by itself.
      onAuthenticationFailed: () => setTimeout(() => void provider.authenticate(), 200),
    });
    provider.attach();
    const text = () => doc.getText("content").toString();
    const page = {
      user,
      text,
      /** The version it types on: moved only by this service's word. */
      proven: this.document,
      /** What its document had when its last save was answered. */
      saved: null,
      saving: Promise.resolve(),
      type: (at, what) => doc.getText("content").insert(at, what),
      isSent: () => provider.synced && !provider.hasUnsyncedChanges,
      leave: () => (provider.destroy(), socket.destroy()),
      doc,
      provider,
    };
    await until(`${user} has it open`, page.isSent);
    return page;
  }
}

const seed = Number(process.env.SEAM_SEED ?? 1);
const rounds = Number(process.env.SEAM_ROUNDS ?? 3);
let last = seed * 7919;
const random = () => (last = (last * 48271) % 0x7fffffff) / 0x7fffffff;
const pick = (n) => Math.floor(random() * n);

const wrong = [];
const checks = [];
let includesChecked = 0;

let backend = await startBackend();
let host = await startHost();
const people = await (await fetch(`${API}/seam/who`)).json();
await until("this service is well", async () => (await fetch(`${HOST}/health`)).status === 200);
console.log(`backend and host are up; their logs are in ${LOGS}`);

for (let round = 0; round < rounds; round += 1) {
  const file = await new File(people).create("start\n");
  const words = [];
  const saves = new Map();
  let made = 0;
  let [isHostDown, isBackendDown] = [false, false];

  const open = async (user) => {
    const page = await file.join(user);
    // Each word of a version this service says the page has must be in the page at that moment.
    page.provider.on("stateless", ({ payload }) => {
      const version = JSON.parse(payload).includes;
      page.proven = version;
      const had = page.text();
      const check = async () => {
        for (let tries = 0; tries < 80; tries += 1) {
          const said = await file.text(version).catch(() => undefined);
          if (said === undefined) {
            await wait(300); // The backend is down, or the version was not a version of the file.
            continue;
          }
          includesChecked += 1;
          for (const word of said.match(/<[^>]*>/g) ?? []) if (!had.includes(word)) wrong.push(["said to include a version it lacked", round, version, word]);
          return;
        }
      };
      checks.push(check());
    });
    return page;
  };
  const pages = [await open("ada"), await open("ben"), await open("ada")];

  const type = (page) => {
    const word = `<${page.user[0]}${(made += 1)}>`;
    const text = page.text();
    const lines = [0, ...[...text.matchAll(/\n/g)].map(({ index }) => index + 1)];
    page.type(lines[pick(lines.length)], `${word}\n`);
    words.push(word);
  };
  /** As a page saves: its exact text, the version it is proven to have, and all its document has beyond its last answered save. */
  const save = (page) => {
    const [content, has] = [page.text(), Y.encodeStateVector(page.doc)];
    const update = Buffer.from(page.saved ? Y.encodeStateAsUpdate(page.doc, page.saved) : Y.encodeStateAsUpdate(page.doc)).toString("base64");
    const body = { op: "save", transaction: makeId(), id: file.id, document: file.document, content_version: page.proven, content, update };
    saves.set(body.transaction, { content, user: page.user });
    page.saving = page.saving.then(async () => {
      for (;;) {
        const answer = await file.send(body, page.user).catch(() => undefined);
        if (answer === undefined || answer.status >= 500) {
          await wait(200);
          continue;
        }
        if (answer.status !== 200) wrong.push(["a save was refused", answer]);
        else page.saved = has;
        return;
      }
    });
  };
  const writeFromOutside = async () => {
    const head = await file.head();
    const text = await file.text(head);
    const word = `<w${(made += 1)}>`;
    const { status } = await file.write(random() < 0.5 ? `${word}\n${text}` : `${text}${word}\n`, head);
    if (status === 200) words.push(word);
  };

  for (let step = 0; step < 60; step += 1) {
    const page = pages[pick(pages.length)];
    const what = random();
    if (what < 0.6) type(page);
    else if (what < 0.8) save(page);
    else if (what < 0.88 && !isBackendDown) await writeFromOutside().catch(() => undefined);
    else if (what < 0.92 && !isHostDown) {
      isHostDown = true;
      await kill(host);
      setTimeout(async () => ((host = await startHost()), (isHostDown = false)), pick(1_500));
    } else if (what < 0.94 && !isBackendDown) {
      isBackendDown = true;
      await kill(backend);
      void startBackend("--keep").then((started) => ((backend = started), (isBackendDown = false)));
    }
    await wait(pick(250));
  }

  await until("both are up again", () => !isHostDown && !isBackendDown, 120_000);
  await Promise.all(pages.map(({ saving }) => saving));
  const isAtRest = async () =>
    (await file.isSettled()) && pages.every((page) => page.isSent()) && new Set(pages.map((page) => page.text())).size === 1 && (await file.text()) === pages[0].text();
  await until("everything is at rest", isAtRest, 90_000).catch(() => wrong.push(["never at rest", round, pages.map((page) => [page.isSent(), page.text().length])]));

  const text = await file.text();
  for (const word of words) if (text.split(word).length !== 2) wrong.push(["a word is not in the file once", round, word, text.split(word).length - 1]);
  for (const [id, { content, user }] of saves) if ((await file.text(id, user)) !== content) wrong.push(["a save does not read back to the letter", round, id, user]);
  for (const [id, origin, user] of await file.versions()) if ((user === null) !== (origin === "merge")) wrong.push(["a version's author", round, id, origin, user]);
  console.log(`round ${round + 1} of ${rounds}: ${words.length} words, ${saves.size} saves`);
  pages.forEach((page) => page.leave());
}

await Promise.all(checks);
const health = await fetch(`${HOST}/health`).then((answer) => answer.json());
console.log(`${includesChecked} times a page was told what it has; health: ${JSON.stringify(health)}`);
if (wrong.length > 0) console.error(`WRONG, ${wrong.length}:\n${wrong.slice(0, 20).map((one) => JSON.stringify(one)).join("\n")}\nlogs: ${LOGS}`);
else console.log("nothing wrong");
process.exit(wrong.length === 0 ? 0 : 1);
