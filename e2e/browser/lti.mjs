// Launching from a course, in real browsers, from a made-up LMS.
//
// The LMS is this script. Its pages are served on 127.0.0.1, which to a
// browser is another site than the app on localhost, as a real LMS is: so the
// launch's POST back to the app is cross-site, and the cookie that ties a
// launch to the browser that began it has to survive that, as it must in
// production. Its keys are its own (RSA, made here), and its public keyset is
// served where the backend's container can fetch it: on the stack's docker
// network gateway, and nowhere else.
//
// It checks, with an admin and people launching from the course:
//  - the admin panel shows the tool's URLs, and registers the LMS;
//  - a launch from a course not yet connected signs in and says so;
//  - the admin connects that course to the seeded one, in the panel;
//  - a launch then lands in the activity's workspace, enrolled, and a login
//    begun by a POST from the LMS (rather than a link) does the same;
//  - a launch carried to a second browser is refused there, and used up;
//  - however many logins a browser begins, it holds one cookie of five;
//  - the backend fetched the LMS's keys; and the tool's keyset is served.
//
//   DEV_ID=lti ./dev.sh                        # any stack; then, from the repo root:
//   NETWORK=wsfs-aitutor-lti_default node e2e/browser/lti.mjs
//   SHOTS=/some/dir ...                       # and keep screenshots
//
// NETWORK is the stack's docker network (`docker network ls`); its gateway is
// where the keyset is served. Nothing is left registered afterwards.
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";

const { launch, newContext, APP, treeShown } = await import("./agent.mjs").then(async (agent) => ({
  ...agent,
  treeShown: (await import("./lib.mjs")).treeShown,
}));

const NETWORK = process.env.NETWORK ?? "wsfs-aitutor_default";
const SHOTS = process.env.SHOTS;
const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";
const COURSE = process.env.COURSE ?? "Intro to Programming";
const gateway = execFileSync("docker", [
  "network",
  "inspect",
  NETWORK,
  "-f",
  "{{(index .IPAM.Config 0).Gateway}}",
])
  .toString()
  .trim();

const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// --- The LMS ---------------------------------------------------------------------

const stamp = Date.now().toString(36);
const LMS = {
  name: `Example LMS ${stamp}`,
  issuer: `https://lms-${stamp}.example.edu`,
  clientId: `tutor-${stamp}`,
  deployment: "deployment-1",
  context: `course-${stamp}`,
};
const people = {
  ada: { sub: `lms-ada-${stamp}`, email: `ada-${stamp}@example.edu`, name: "Ada", roles: ["Learner"] },
  grace: { sub: `lms-grace-${stamp}`, email: `grace-${stamp}@example.edu`, name: "Grace", roles: ["Learner"] },
};
const MEMBERSHIP = "http://purl.imsglobal.org/vocab/lis/v2/membership#";
const CLAIM = "https://purl.imsglobal.org/spec/lti/claim/";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = `lms-key-${stamp}`;
const jwk = { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" };
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const signed = (claims) => {
  const body = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64(claims)}`;
  return `${body}.${sign("sha256", Buffer.from(body), privateKey).toString("base64url")}`;
};

let tool; // the tool's URLs, as the admin panel shows them
const asked = []; // every authentication request the tool sent here
const held = new Map(); // state -> the launch form, for those not posted at once
let keysetFetches = 0;

const html = (res, body, status = 200) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><meta charset="utf-8"><title>Example LMS</title>${body}`);
};
const escape = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const fields = (values) =>
  Object.entries(values)
    .map(([k, v]) => `<input type="hidden" name="${escape(k)}" value="${escape(v)}">`)
    .join("");
const params = async (req, url) => {
  if (req.method !== "POST") return Object.fromEntries(url.searchParams);
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return Object.fromEntries(new URLSearchParams(raw));
};
const launchForm = ({ redirect, state, token }, submit) =>
  `<form id="launch" method="post" action="${escape(redirect)}">${fields({ id_token: token, state })}` +
  `<button>Continue to the tutor</button></form>` +
  (submit ? `<script>document.getElementById("launch").submit()</script>` : "");

const lms = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  // The course page: a link (or a form) that starts the tool's login.
  if (url.pathname === "/course") {
    const who = url.searchParams.get("who");
    const method = url.searchParams.get("method") ?? "get";
    const hint = { activity: url.searchParams.get("activity"), hold: url.searchParams.has("hold") };
    return html(
      res,
      `<h1>Intro to Programming (CS101)</h1>` +
        `<form method="${method}" action="${escape(tool.login_url)}">` +
        fields({
          iss: LMS.issuer,
          login_hint: who,
          target_link_uri: tool.launch_url,
          lti_message_hint: b64(hint),
          client_id: LMS.clientId,
          lti_deployment_id: LMS.deployment,
        }) +
        `<button>Open the tutor</button></form>`,
    );
  }
  // The authentication request: answered with a signed launch, posted back.
  if (url.pathname === "/auth") {
    const p = await params(req, url);
    asked.push(p);
    const person = people[p.login_hint];
    const hint = JSON.parse(Buffer.from(p.lti_message_hint ?? "", "base64url").toString() || "{}");
    const refused =
      p.scope !== "openid" ||
      p.response_type !== "id_token" ||
      p.response_mode !== "form_post" ||
      p.prompt !== "none" ||
      p.client_id !== LMS.clientId ||
      p.redirect_uri !== tool.launch_url ||
      !p.state ||
      !p.nonce ||
      !person;
    if (refused) return html(res, `<p>Refused: ${escape(JSON.stringify(p))}</p>`, 400);
    const now = Math.floor(Date.now() / 1000);
    const token = signed({
      iss: LMS.issuer,
      aud: LMS.clientId,
      sub: person.sub,
      iat: now,
      exp: now + 300,
      nonce: p.nonce,
      email: person.email,
      name: person.name,
      [`${CLAIM}message_type`]: "LtiResourceLinkRequest",
      [`${CLAIM}version`]: "1.3.0",
      [`${CLAIM}deployment_id`]: LMS.deployment,
      [`${CLAIM}target_link_uri`]: tool.launch_url,
      [`${CLAIM}resource_link`]: { id: `link-${stamp}`, title: "The tutor" },
      [`${CLAIM}roles`]: person.roles.map((r) => MEMBERSHIP + r),
      [`${CLAIM}context`]: { id: LMS.context, title: "Intro to Programming", label: "CS101" },
      [`${CLAIM}custom`]: hint.activity ? { activity: hint.activity } : {},
    });
    const form = { redirect: p.redirect_uri, state: p.state, token };
    if (hint.hold) held.set(p.state, form);
    return html(res, launchForm(form, !hint.hold));
  }
  // A held launch, handed to whichever browser asks: as a stolen one would be.
  if (url.pathname === "/again") {
    const form = held.get(url.searchParams.get("state"));
    return form ? html(res, launchForm(form, true)) : html(res, "<p>No such launch</p>", 404);
  }
  html(res, "<p>Not here</p>", 404);
});
const keyset = createServer((req, res) => {
  if (req.url !== "/jwks") return res.writeHead(404).end();
  keysetFetches += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ keys: [jwk] }));
});
const listen = (server, host) =>
  new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
const lmsPort = await listen(lms, "127.0.0.1");
const keysetPort = await listen(keyset, gateway);
const LMS_URL = `http://127.0.0.1:${lmsPort}`;
const KEYSET_URL = `http://${gateway}:${keysetPort}/jwks`;

// --- The browsers ---------------------------------------------------------------

const browser = await launch();
const shot = async (page, name) => SHOTS && page.screenshot({ path: `${SHOTS}/lti-${name}.png`, fullPage: true });
const failures = [];
const watch = (page, who) => {
  page.on("pageerror", (e) => failures.push(`${who}: ${e.message}`));
};
const goAdmin = async (page) => {
  await page.goto(
    `${APP}/backend/dev/session?email=admin%40example.edu&route=${encodeURIComponent("/admin?panel=LtiSetup")}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  await page.waitForSelector("[data-lti-setup] [data-tool=login]", { timeout: 90_000 });
};
/** From the LMS's course page, as `who`: through the login and the launch, to wherever it lands. */
const launchAs = async (context, who, { method = "get", hold = false } = {}) => {
  const page = await context.newPage();
  watch(page, who);
  const query = new URLSearchParams({ who, method, activity: ACTIVITY });
  if (hold) query.set("hold", "1");
  await page.goto(`${LMS_URL}/course?${query}`, { waitUntil: "domcontentloaded" });
  await Promise.all([
    page.waitForURL((u) => (hold ? u.pathname === "/auth" : u.host !== new URL(LMS_URL).host), {
      timeout: 90_000,
    }),
    page.getByRole("button", { name: "Open the tutor" }).click(),
  ]);
  await page.waitForLoadState("domcontentloaded");
  return page;
};

try {
  // The admin registers the LMS, in the panel.
  const admin = await newContext(browser);
  const panel = await admin.newPage();
  watch(panel, "admin");
  await goAdmin(panel);
  tool = {
    login_url: await panel.locator("[data-tool=login]").textContent(),
    launch_url: await panel.locator("[data-tool=launch]").textContent(),
    jwks_url: await panel.locator("[data-tool=jwks]").textContent(),
  };
  check(
    "the panel gives the tool's URLs, through the app's own address",
    tool.login_url === `${APP}/backend/lti/login` && tool.launch_url === `${APP}/backend/lti/launch`,
    JSON.stringify(tool),
  );
  const form = panel.locator("[data-platform-form]");
  await form.locator('[name="name"]').fill(LMS.name);
  await form.locator('[name="issuer"]').fill(LMS.issuer);
  await form.locator('[name="client_id"]').fill(LMS.clientId);
  await form.locator('[name="auth_url"]').fill(`${LMS_URL}/auth`);
  await form.locator('[name="jwks_url"]').fill(KEYSET_URL);
  await form.locator('[name="deployments"]').fill(LMS.deployment);
  await form.getByRole("button", { name: "Register" }).click();
  await panel.waitForSelector(`[data-platform="${LMS.name}"]`, { timeout: 30_000 });
  check("the panel registers the LMS", true);
  await shot(panel, "registered");

  // Ada launches before the course is connected.
  const ada = await newContext(browser);
  let page = await launchAs(ada, "ada");
  const first = await page.textContent("body");
  check(
    "a launch from a course not connected yet signs in, and says so",
    page.url() === tool.launch_url && first.includes("hasn't been connected"),
    `${page.url()} :: ${first.trim().slice(0, 160)}`,
  );
  check(
    "the tool asked the LMS as LTI asks",
    asked.length === 1 && asked[0].redirect_uri === tool.launch_url && asked[0].login_hint === "ada",
  );
  check("the backend fetched the LMS's keys from it", keysetFetches >= 1, `${keysetFetches} fetch(es)`);
  await shot(page, "not-connected");

  // The admin connects it.
  await goAdmin(panel);
  const row = panel.locator(`[data-context="${LMS.context}"]`);
  await row.waitFor({ timeout: 30_000 });
  check("the course launched from is listed, unconnected", (await row.textContent()).includes("Intro to Programming"));
  await row.locator("select").selectOption({ label: COURSE });
  await row.getByRole("button", { name: "Connect" }).click();
  await panel.waitForFunction(
    (context) => document.querySelector(`[data-context="${context}"]`)?.textContent?.includes("now:"),
    LMS.context,
    { timeout: 30_000 },
  );
  check("the panel connects it to a course here", (await row.textContent()).includes(`now: ${COURSE}`));
  await shot(panel, "connected");

  // Ada again: into the activity's workspace, enrolled by the launch.
  page = await launchAs(ada, "ada");
  await treeShown(page);
  check(
    "a launch lands in the activity's workspace",
    new URL(page.url()).pathname === "/app/" && new URL(page.url()).searchParams.get("activity") === ACTIVITY,
    page.url(),
  );
  await shot(page, "workspace");

  // Grace's LMS begins the login with a POST rather than a link.
  const grace = await newContext(browser);
  page = await launchAs(grace, "grace", { method: "post" });
  await treeShown(page);
  check("a login begun by a POST lands there too", new URL(page.url()).pathname === "/app/", page.url());

  // A launch carried to another browser: refused there, and used up.
  const thief = await newContext(browser);
  const before = asked.length;
  const held_page = await launchAs(ada, "ada", { hold: true });
  const state = asked[before]?.state;
  const stolen = await thief.newPage();
  watch(stolen, "thief");
  await Promise.all([
    stolen.waitForURL(tool.launch_url, { timeout: 30_000 }),
    stolen.goto(`${LMS_URL}/again?state=${encodeURIComponent(state)}`),
  ]);
  const said = await stolen.textContent("body");
  check("a launch posted from another browser is refused", said.includes("another browser"), said.trim().slice(0, 120));
  const thiefCookies = (await thief.cookies(APP)).map((c) => c.name);
  check("and signs nobody in there", !thiefCookies.includes("refresh_token"), thiefCookies.join(", "));
  await Promise.all([
    held_page.waitForURL(tool.launch_url, { timeout: 30_000 }),
    held_page.getByRole("button", { name: "Continue to the tutor" }).click(),
  ]);
  check(
    "and the browser that began it finds it used up",
    (await held_page.textContent("body")).includes("already used"),
  );

  // However many logins a browser begins, it holds one cookie of the newest
  // few, and keeps its session.
  for (let n = 0; n < 7; n += 1) await (await launchAs(ada, "ada", { hold: true })).close();
  const jar = await ada.cookies(APP);
  const states = jar.filter((c) => c.name.includes("lti_state"));
  check(
    "seven logins begun leave one cookie of five states, and the session",
    states.length === 1 &&
      states[0].name === "__Host-lti_states" &&
      states[0].value.split(".").length === 5 &&
      jar.some((c) => c.name === "refresh_token"),
    jar.map((c) => `${c.name}(${c.value.length})`).join(", "),
  );

  // The tool's own keyset.
  const keys = await (await fetch(tool.jwks_url)).json();
  check(
    "the tool's keyset is served, public half only",
    keys.keys?.length >= 1 && keys.keys.every((k) => k.kty === "RSA" && !("d" in k)),
  );

  // Unregister: nothing left behind.
  await goAdmin(panel);
  const mine = panel.locator(`[data-platform="${LMS.name}"]`);
  await mine.getByRole("button", { name: "Remove", exact: true }).click();
  await mine.getByRole("button", { name: /Remove: its launches stop/ }).click();
  await mine.waitFor({ state: "detached", timeout: 30_000 });
  check("the panel removes the LMS", true);

  check("no page threw", failures.length === 0, failures.join(" | "));
} catch (error) {
  check("ran to the end", false, error.stack ?? String(error));
} finally {
  await browser.close();
  lms.close();
  keyset.close();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n  ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
