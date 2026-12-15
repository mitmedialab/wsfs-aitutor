// An AI agent's sign-in, end to end: a token issued in the admin panel, used
// from outside the browser, then revoked in the panel.
//
// It checks:
//  - the AgentTokens panel issues a token and shows it once;
//  - POST /login/agent, with the token and an email in two headers, gives an
//    access token that the API takes as that person, and no cookie;
//  - naming an admin's email gets admin, and a student's doesn't;
//  - an email with no account is refused, and makes none;
//  - the panel shows the token as used;
//  - revoked in the panel, the token is refused;
//  - the backend's log names the token by its name, and never holds it.
//
//   AGENT_LOGIN=1 in backend/.env, then:
//   DEV_ID=x ./dev.sh                                  # any stack; then, from the repo root:
//   BACKEND=wsfs-aitutor-backend-x node e2e/browser/agent-login.mjs
//   SHOTS=/some/dir ...                                # and keep screenshots
//
// BACKEND is the backend's container (`docker ps`), whose log is read. The
// token it issues is revoked before it ends.
import { spawnSync } from "node:child_process";

const { launch, newContext, APP } = await import("./agent.mjs");

const BACKEND = process.env.BACKEND ?? "wsfs-aitutor-backend";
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

const browser = await launch();
const failures = [];
const shot = async (page, name) =>
  SHOTS && page.screenshot({ path: `${SHOTS}/agent-login-${name}.png`, fullPage: true });

let token;
try {
  // The student the agent will act as: an account, as an admin would make one.
  await fetch(`${API}/dev/login?email=${encodeURIComponent(STUDENT)}`);

  const admin = await newContext(browser);
  const panel = await admin.newPage();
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

  await panel.reload({ waitUntil: "domcontentloaded" });
  await panel.waitForSelector(`[data-token="${NAME}"]`, { timeout: 30_000 });
  check("the panel shows it used", !(await row.textContent()).includes("never"));

  await row.getByRole("button", { name: "Revoke", exact: true }).click();
  await row.getByRole("button", { name: "Revoke: it stops signing in" }).click();
  await panel.waitForSelector(`[data-token="${NAME}"][data-standing="revoked"]`, { timeout: 30_000 });
  await shot(panel, "revoked");
  const afterRevoke = await signIn(token, STUDENT);
  check("revoked in the panel, it is refused", afterRevoke.status === 401, `${afterRevoke.status}`);

  // Both streams: the backend's own lines are warnings, which go to stderr.
  const log = spawnSync("docker", ["logs", "--since", "10m", BACKEND], { encoding: "utf8" });
  const logged = `${log.stdout}${log.stderr}`;
  const lines = logged.split("\n").filter((l) => l.includes("agent sign-in"));
  check(
    "the log names each use by the token's name",
    lines.some((l) => l.includes(`'${NAME}' signed in as ${STUDENT}`)) &&
      lines.some((l) => l.includes(`'${NAME}' is revoked`)),
    `${lines.length} lines`,
  );
  check("and never holds the token", !logged.includes(token) && !logged.includes(token.slice(11, 31)));
  check("no page errors", failures.length === 0, failures.join("; "));
} catch (error) {
  check("ran to the end", false, error?.stack ?? String(error));
} finally {
  await browser.close();
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
