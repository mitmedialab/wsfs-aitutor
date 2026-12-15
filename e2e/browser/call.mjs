// A shared workspace's call, in two browsers: who is offered one, what each is
// signed for, and how far a join gets.
//
// RUN WITH CREDENTIALS SET, made-up ones being enough: put any value in
// ZOOM_VIDEO_SDK_KEY and ZOOM_VIDEO_SDK_SECRET in backend/.env before
// ./dev.sh. A join then goes all the way -- the ticket, the SDK, its assets
// from Zoom's CDN, Zoom itself -- and Zoom refuses the key, which is what the
// panel must say. With a real key the joins succeed instead, and this checks
// only what comes before.
//
//   node e2e/browser/call.mjs                        # from the repo root
//   SECRET=<the made-up secret> SHOTS=/some/dir node e2e/browser/call.mjs
//
// SECRET, if given, is looked for in everything the browsers received.
const { launch, newContext, enroll, enter, APP } = await import("./agent.mjs");
const { available } = await (
  await fetch(`${APP}/backend/call/available`)
)
  .json()
  .catch(() => ({}));
if (!available) {
  console.log(
    "  calls are not configured: set ZOOM_VIDEO_SDK_KEY and ZOOM_VIDEO_SDK_SECRET in backend/.env, then ./dev.sh",
  );
  process.exit(1);
}
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(
    `  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`,
  );
};
const stamp = Date.now().toString(36);
const A = `call-a-${stamp}@example.edu`,
  B = `call-b-${stamp}@example.edu`;
enroll(A);
enroll(B);
const browser = await launch();
const claims = (jwt) =>
  JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
const watch = (page, who, log) => {
  page.on("response", async (r) => {
    const u = r.url();
    if (u.includes("/call/token")) {
      let body = null;
      try {
        body = await r.json();
      } catch {}
      log.push({ who, token: r.status(), body });
    } else if (/zoom\.us|cloudfront\.net/.test(u))
      log.push({ who, zoom: new URL(u).host, status: r.status() });
  });
  page.on("console", (m) => {
    if (m.type() === "error")
      log.push({ who, console: m.text().slice(0, 200) });
  });
};
const callButton = (page) =>
  page.locator('button[aria-label="Call"], button[aria-label^="In a call"]');
const join = async (page, name) => {
  await callButton(page).click();
  const panel = page.locator("[data-call-panel]");
  await panel.waitFor({ timeout: 10_000 });
  await panel.locator("input").fill(name);
  await panel.getByRole("button", { name: "Join" }).click();
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    const alert = await panel
      .locator('[role="alert"]')
      .textContent()
      .catch(() => null);
    if (alert) return { failed: alert, ms: Date.now() - started };
    if ((await panel.locator("video-player-container").count()) > 0)
      return { joined: true, ms: Date.now() - started };
    await page.waitForTimeout(250);
  }
  return { timeout: true };
};
const log = [];
try {
  const pageA = await enter(await newContext(browser), {
    email: A,
    activity: "week-1-python",
  });
  watch(pageA, "A", log);
  await pageA.waitForTimeout(2500);
  check(
    "an unshared workspace offers no call",
    (await callButton(pageA).count()) === 0,
  );

  await pageA
    .locator("button[data-slot=popover-trigger]")
    .filter({ hasText: /^\s*Share\s*$/ })
    .click();
  await pageA.waitForTimeout(1500);
  const link = await pageA
    .locator("input[readonly], input[value*='user=']")
    .evaluateAll((els) =>
      els.map((e) => e.value).find((v) => v.includes("user=")),
    );
  await pageA.keyboard.press("Escape");
  check(
    "sharing it brings the Call button",
    (await callButton(pageA).count()) === 1,
  );

  const ctxB = await newContext(browser);
  const pageB = await ctxB.newPage();
  watch(pageB, "B", log);
  const url = new URL(link, APP);
  await pageB.goto(
    `${APP}/backend/dev/session?email=${encodeURIComponent(B)}&route=${encodeURIComponent(url.pathname + url.search)}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  await pageB.waitForFunction(
    () =>
      (document
        .querySelector("file-tree-container")
        ?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    undefined,
    { timeout: 120_000 },
  );
  await pageB.waitForTimeout(1500);
  check(
    "the visitor sees the Call button",
    (await callButton(pageB).count()) === 1,
  );

  const a = await join(pageA, "Ada");
  const b = await join(pageB, "Grace");
  console.log(`  A join → ${JSON.stringify(a)}`);
  console.log(`  B join → ${JSON.stringify(b)}`);
  const tokens = log.filter((e) => e.token);
  const tokA = tokens.find((e) => e.who === "A"),
    tokB = tokens.find((e) => e.who === "B");
  check(
    "A's ticket is issued, as host",
    tokA?.token === 200 &&
      claims(tokA.body.signature).role_type === 1 &&
      tokA.body.host === true,
  );
  check(
    "B's ticket is issued, as participant, for the same session",
    tokB?.token === 200 &&
      claims(tokB.body.signature).role_type === 0 &&
      tokB.body.topic === tokA?.body.topic,
  );
  const zoom = [
    ...new Set(
      log.filter((e) => e.zoom).map((e) => `${e.who} ${e.zoom} ${e.status}`),
    ),
  ];
  console.log(`  zoom traffic: ${zoom.join(", ") || "none"}`);
  check("the SDK reached Zoom", zoom.length > 0);
  check(
    "Zoom's answer is shown: joined, or its refusal said",
    (a.joined || Boolean(a.failed)) && (b.joined || Boolean(b.failed)),
    `${a.failed ?? "joined"} | ${b.failed ?? "joined"}`,
  );
  // With a made-up key: Zoom said no, and saying no must leave the way open.
  if (a.failed) {
    const panelA = pageA.locator("[data-call-panel]");
    const joinA = panelA.getByRole("button", { name: "Join" });
    check(
      "after the refusal, Join can be pressed again",
      (await joinA.count()) === 1 && (await joinA.isEnabled()),
      (await panelA.locator("button[type=submit]").textContent())?.trim(),
    );
    await joinA.click();
    let again = null;
    const retried = Date.now();
    while (Date.now() - retried < 90_000 && !again) {
      const t = log.filter((e) => e.who === "A" && e.token).length;
      const alert = await panelA
        .locator('[role="alert"]')
        .textContent()
        .catch(() => null);
      if (t >= 2 && alert && (await joinA.isEnabled()))
        again = { alert, ms: Date.now() - retried };
      else await pageA.waitForTimeout(250);
    }
    check(
      "a second try reaches Zoom again, and is refused again",
      Boolean(again),
      JSON.stringify(again),
    );
  }
  if (process.env.SECRET)
    check(
      "the secret never reached a browser",
      !JSON.stringify(log).includes(process.env.SECRET),
    );
  if (process.env.SHOTS) {
    await pageA.screenshot({ path: `${process.env.SHOTS}/call-a.png` });
    await pageB.screenshot({ path: `${process.env.SHOTS}/call-b.png` });
  }
  const errors = log
    .filter((e) => e.console)
    .map((e) => `${e.who}: ${e.console}`);
  if (errors.length)
    console.log(
      `  console errors:\n    ${[...new Set(errors)].slice(0, 8).join("\n    ")}`,
    );
} catch (error) {
  check("no exception", false, String(error).slice(0, 300));
} finally {
  await browser.close();
}
process.exit(results.every(Boolean) ? 0 : 1);
