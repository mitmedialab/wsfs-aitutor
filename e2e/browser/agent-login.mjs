// An AI agent's sign-in, end to end: a token issued in the admin panel, used
// from outside the browser, then revoked in the panel.
//
// It checks:
//  - the AgentTokens panel issues a token and shows it once;
//  - POST /login/agent, with the token and an email in two headers, gives an
//    access token that the API takes as that person, and no cookie;
//  - naming an admin's email gets admin, and a student's doesn't;
//  - signed in as the admin, it still can't issue itself a token, make an
//    admin, or log the person out;
//  - an email with no account is refused, and makes none;
//  - an email header given twice is refused;
//  - the panel shows the token as used;
//  - revoked in the panel, the token is refused, and the session it made
//    ends at once;
//  - the backend's log names the token by its name, and never holds it.
//
//   AGENT_LOGIN=1 in backend/.env, then:
//   DEV_ID=x ./dev.sh                                  # any stack; then, from the repo root:
//   BACKEND=wsfs-aitutor-backend-x node e2e/browser/agent-login.mjs
//   SHOTS=/some/dir ...                                # and keep screenshots
//
// BACKEND is the backend's container (`docker ps`), whose log is read; for a
// backend run outside docker, BACKEND_LOG names the file its output goes to
// instead. The token it issues is revoked before it ends, whatever happens.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";

const { launch, newContext, APP } = await import("./agent.mjs");

const BACKEND = process.env.BACKEND ?? "wsfs-aitutor-backend";
const BACKEND_LOG = process.env.BACKEND_LOG;
const SHOTS = process.env.SHOTS;
const API = `${APP}/backend`;
const ADMIN = "admin@example.edu";

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const stamp = Date.now().toString(36);
const NAME = `e2e agent ${stamp}`;
const STUDENT = `agent-student-${stamp}@example.edu`;

const signIn = (token, email) =>
  fetch(`${API}/login/agent`, {
    method: "POST",
    headers: { Authorization: `Agent ${token}`, "X-Agent-Email": email },
  });
const as = (answer) => ({ Authorization: `Bearer ${answer.access_token}` });

// Node's own client, because fetch joins a header given twice into one.
const signInTwice = (token, emails) =>
  new Promise((resolve, reject) => {
    const sent = request(`${API}/login/agent`, {
      method: "POST",
      headers: { Authorization: `Agent ${token}`, "X-Agent-Email": emails },
    });
    sent.on("response", (answer) => (answer.resume(), resolve(answer.statusCode)));
    sent.on("error", reject);
    sent.end();
  });

// From the admin's page, with its session: revoke whatever this run issued
// that still stands. What the panel's own Revoke does, for a run that stopped
// first, and for a token the agent should never have been able to issue.
const revokeIfLive = (page, name) =>
  page.evaluate(async (name) => {
    const access = await (await fetch("/backend/login/access_token", { credentials: "include" })).json();
    const auth = { Authorization: `Bearer ${access.access_token}`, "Content-Type": "application/json" };
    const { tokens } = await (await fetch("/backend/admin/agent/tokens", { headers: auth })).json();
    const live = tokens.filter((t) => t.name.startsWith(name) && !t.revoked_at);
    for (const { id } of live)
      await fetch("/backend/admin/agent/token/revoke", { method: "POST", headers: auth, body: JSON.stringify({ id }) });
    return live.map((t) => t.name).join(", ");
  }, name);

const browser = await launch();
const failures = [];
const shot = async (page, name) =>
  SHOTS && page.screenshot({ path: `${SHOTS}/agent-login-${name}.png`, fullPage: true });

let token;
let panel;
try {
  // The student the agent will act as: an account, as an admin would make one.
  await fetch(`${API}/dev/login?email=${encodeURIComponent(STUDENT)}`);

  const admin = await newContext(browser);
  panel = await admin.newPage();
  panel.on("pageerror", (e) => failures.push(e.message));
  await panel.goto(
    `${API}/dev/session?email=${encodeURIComponent(ADMIN)}&route=${encodeURIComponent("/admin?panel=AgentTokens")}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  await panel.waitForSelector("[data-agent-tokens] [data-issue-form]", { timeout: 90_000 });
  const on = (await panel.locator("[data-off]").count()) === 0;
  check("the panel says agents may sign in here", on, on ? "" : "start the stack with AGENT_LOGIN=1 in backend/.env");

  const form = panel.locator("[data-issue-form]");
  await form.locator('[name="name"]').fill(NAME);
  await form.locator('[name="days"]').fill("1");
  await form.getByRole("button", { name: "Issue" }).click();
  await panel.waitForSelector("[data-token-value]", { timeout: 30_000 });
  token = (await panel.locator("[data-token-value]").textContent()).trim();
  check("the panel issues a token and shows it", /^wsfs_agent_[A-Za-z0-9_-]{43}$/.test(token));
  await shot(panel, "issued");
  await panel.getByRole("button", { name: "Done", exact: true }).click();
  const row = panel.locator(`[data-token="${NAME}"]`);
  check(
    "once Done, it's gone from the page and listed as active",
    !(await panel.content()).includes(token) && (await row.getAttribute("data-standing")) === "active",
  );

  // The agent: from here, no browser.
  const student = await signIn(token, STUDENT);
  const studentBody = await student.json();
  const info = await (await fetch(`${API}/user/info`, { headers: as(studentBody) })).json();
  check(
    "a sign-in as the student is the student, to the API",
    student.status === 200 && info.email === STUDENT,
    `${student.status} ${info.email}`,
  );
  check("and leaves no cookie", student.headers.get("set-cookie") === null);
  const studentAdmin = await fetch(`${API}/admin/check`, { headers: as(studentBody) });
  check("the student is no admin", studentAdmin.status === 403, `${studentAdmin.status}`);

  const asAdmin = await (await signIn(token, ADMIN.toUpperCase())).json();
  const adminCheck = await fetch(`${API}/admin/check`, { headers: as(asAdmin) });
  check("naming the admin's email (in any case) is admin", adminCheck.status === 200, `${adminCheck.status}`);
  const selfIssued = await fetch(`${API}/admin/agent/token`, {
    method: "POST",
    headers: { ...as(asAdmin), "Content-Type": "application/json" },
    body: JSON.stringify({ name: `${NAME} self-issued`, days: 365 }),
  });
  const selfIssuedText = await selfIssued.text();
  check(
    "as the admin, it still can't issue itself a token",
    selfIssued.status === 403 && !selfIssuedText.includes("wsfs_agent_"),
    `${selfIssued.status}`,
  );

  const madeAdmin = await fetch(`${API}/admin/user/create`, {
    method: "POST",
    headers: { ...as(asAdmin), "Content-Type": "application/json" },
    body: JSON.stringify({ email: `agent-made-admin-${stamp}@example.edu`, platform_admin: true }),
  });
  check("as the admin, it still can't make an admin", madeAdmin.status === 403, `${madeAdmin.status}`);
  const loggedOut = await fetch(`${API}/login/logout`, { method: "POST", headers: as(asAdmin) });
  check("it can't log the person out everywhere", loggedOut.status === 403, `${loggedOut.status}`);

  // How many accounts have this email, from the dev routes' view of the table.
  const accounts = async (email) => {
    const page = await fetch(`${API}/dev/db?model=User&column=email&value=${encodeURIComponent(email)}`);
    return Number((await page.text()).match(/- (\d+) results/)?.[1] ?? NaN);
  };
  const nobody = `nobody-${stamp}@example.edu`;
  const refused = await signIn(token, nobody);
  const counted = { nobody: await accounts(nobody), student: await accounts(STUDENT) };
  check(
    "an email with no account is refused, and makes none",
    refused.status === 401 && counted.nobody === 0 && counted.student === 1,
    `${refused.status}, ${JSON.stringify(counted)}`,
  );
  // Through the dev server's proxy the two arrive joined into one value, which
  // is no account's; sent straight to the backend, it refuses the pair itself
  // (the backend's tests, and AGENT-LOGIN.md). Refused either way.
  const twice = await signInTwice(token, [ADMIN, STUDENT]);
  check("an email header given twice is refused", twice === 401, `${twice}`);

  await panel.reload({ waitUntil: "domcontentloaded" });
  await panel.waitForSelector(`[data-token="${NAME}"]`, { timeout: 30_000 });
  check("the panel shows it used", !(await row.textContent()).includes("never"));

  await row.getByRole("button", { name: "Revoke", exact: true }).click();
  await row.getByRole("button", { name: "Revoke: it stops signing in" }).click();
  await panel.waitForSelector(`[data-token="${NAME}"][data-standing="revoked"]`, { timeout: 30_000 });
  await shot(panel, "revoked");
  const afterRevoke = await signIn(token, STUDENT);
  check("revoked in the panel, it is refused", afterRevoke.status === 401, `${afterRevoke.status}`);
  const ended = await fetch(`${API}/user/info`, { headers: as(studentBody) });
  check("and the session it made has ended at once", ended.status === 401, `${ended.status}`);

  // Both streams: the backend's own lines are warnings, which go to stderr.
  const log = BACKEND_LOG
    ? { stdout: readFileSync(BACKEND_LOG, "utf8"), stderr: "" }
    : spawnSync("docker", ["logs", "--since", "10m", BACKEND], { encoding: "utf8" });
  const logged = `${log.stdout}${log.stderr}`;
  const lines = logged.split("\n").filter((l) => l.includes("agent sign-in"));
  check(
    "the log names each use by the token's name",
    lines.some((l) => l.includes(`'${NAME}' signed in as '${STUDENT}'`)) &&
      lines.some((l) => l.includes(`'${NAME}' is revoked`)),
    `${lines.length} lines`,
  );
  check("and never holds the token", !logged.includes(token) && !logged.includes(token.slice(11, 31)));
  check("no page errors", failures.length === 0, failures.join("; "));
} catch (error) {
  check("ran to the end", false, error?.stack ?? String(error));
} finally {
  if (token && panel) {
    const left = await revokeIfLive(panel, NAME).catch((e) => `couldn't: ${e.message}`);
    if (left) console.log(`  (revoked what this run left live: ${left})`);
  }
  await browser.close();
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
