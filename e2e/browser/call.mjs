// A shared workspace's call, in two browsers: who is offered one, what each is
// signed for, and what Zoom makes of it.
//
// Needs ZOOM_VIDEO_SDK_KEY and ZOOM_VIDEO_SDK_SECRET in backend/.env before
// ./dev.sh. What it checks depends on the key:
//
//  - A real Video SDK key: both join, each panel lists both people, and with
//    Ada's camera and microphone on, Grace receives media from Zoom. Chromium's
//    fake camera and microphone stand in for real ones. Headless Chromium draws
//    video tiles blank, so it counts the bytes that arrive rather than looking.
//    Each run is about two minutes of a two-person call on the key's account.
//  - A made-up key: the join goes as far as Zoom, Zoom refuses it, the panel
//    says so, and Join can be pressed again.
//
//   node e2e/browser/call.mjs                        # from the repo root
//   SECRET=<the secret> SHOTS=/some/dir node e2e/browser/call.mjs
//
// SECRET, if given, is looked for in everything the browsers received.
const { launch, newContext, enroll, enter, APP } = await import("./agent.mjs");
const { available } = await (await fetch(`${APP}/backend/call/available`)).json().catch(() => ({}));
if (!available) {
  console.log("  calls are not configured: set ZOOM_VIDEO_SDK_KEY and ZOOM_VIDEO_SDK_SECRET in backend/.env, then ./dev.sh");
  process.exit(1);
}
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const stamp = Date.now().toString(36);
const A = `call-a-${stamp}@example.edu`,
  B = `call-b-${stamp}@example.edu`;
enroll(A);
enroll(B);

// A camera and microphone that need no hardware and ask no permission.
const browser = await launch({
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
const context = async () => {
  const made = await newContext(browser);
  await made.grantPermissions(["camera", "microphone"], { origin: APP });
  return made;
};

const claims = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
const log = [];
const watch = (page, who) => {
  page.on("response", async (r) => {
    const u = r.url();
    if (u.includes("/call/token")) {
      let body = null;
      try {
        body = await r.json();
      } catch {}
      log.push({ who, token: r.status(), body });
    } else if (/zoom\.us|cloudfront\.net/.test(u)) log.push({ who, zoom: new URL(u).host, status: r.status() });
  });
  page.on("console", (m) => {
    if (m.type() === "error") log.push({ who, console: m.text().slice(0, 200) });
  });
};

/** Media arriving in a page: Zoom's gateway sends it over websockets, and some over WebRTC. */
const received = async (page) => {
  let ws = 0;
  page.on("websocket", (socket) =>
    socket.on("framereceived", (f) => (ws += typeof f.payload === "string" ? f.payload.length : f.payload.byteLength)),
  );
  return async () => {
    const rtc = await page.evaluate(async () => {
      let bytes = 0;
      for (const pc of window.__connections ?? [])
        (await pc.getStats()).forEach((r) => r.type === "inbound-rtp" && (bytes += r.bytesReceived ?? 0));
      return bytes;
    });
    return ws + rtc;
  };
};
const countConnections = (ctx) =>
  ctx.addInitScript(() => {
    const Real = window.RTCPeerConnection;
    if (!Real) return;
    window.__connections = [];
    window.RTCPeerConnection = function (...args) {
      const made = new Real(...args);
      window.__connections.push(made);
      return made;
    };
    window.RTCPeerConnection.prototype = Real.prototype;
  });

const panelOf = (page) => page.locator("[data-call-panel]");
const callButton = (page) => page.locator('button[aria-label="Call"], button[aria-label^="In a call"]');
const people = (page) => panelOf(page).locator("[data-person]").evaluateAll((els) => els.map((e) => e.getAttribute("data-person")));
const join = async (page, name) => {
  await callButton(page).click();
  const panel = panelOf(page);
  await panel.waitFor({ timeout: 10_000 });
  await panel.locator("input").fill(name);
  await panel.getByRole("button", { name: "Join" }).click();
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    const alert = await panel.locator('[role="alert"]').textContent().catch(() => null);
    if (alert) return { failed: alert, ms: Date.now() - started };
    if ((await panel.locator("video-player-container").count()) > 0) return { joined: true, ms: Date.now() - started };
    await page.waitForTimeout(250);
  }
  return { timeout: true };
};
const until = async (page, test, ms) => {
  const started = Date.now();
  while (Date.now() - started < ms) {
    if (await test()) return true;
    await page.waitForTimeout(500);
  }
  return false;
};

try {
  const pageA = await enter(await context(), { email: A, activity: "week-1-python" });
  watch(pageA, "A");
  await pageA.waitForTimeout(2500);
  check("an unshared workspace offers no call", (await callButton(pageA).count()) === 0);

  await pageA.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  await pageA.waitForTimeout(1500);
  const link = await pageA
    .locator("input[readonly], input[value*='user=']")
    .evaluateAll((els) => els.map((e) => e.value).find((v) => v.includes("user=")));
  await pageA.keyboard.press("Escape");
  check("sharing it brings the Call button", (await callButton(pageA).count()) === 1);

  const ctxB = await context();
  await countConnections(ctxB);
  const pageB = await ctxB.newPage();
  watch(pageB, "B");
  const bytesB = await received(pageB);
  const url = new URL(link, APP);
  await pageB.goto(
    `${APP}/backend/dev/session?email=${encodeURIComponent(B)}&route=${encodeURIComponent(url.pathname + url.search)}`,
    { waitUntil: "domcontentloaded", timeout: 90_000 },
  );
  await pageB.waitForFunction(
    () => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    undefined,
    { timeout: 120_000 },
  );
  await pageB.waitForTimeout(1500);
  check("the visitor sees the Call button", (await callButton(pageB).count()) === 1);

  const a = await join(pageA, "Ada");
  const b = await join(pageB, "Grace");
  console.log(`  A join → ${JSON.stringify(a)}`);
  console.log(`  B join → ${JSON.stringify(b)}`);
  const tokens = log.filter((e) => e.token);
  const tokA = tokens.find((e) => e.who === "A"),
    tokB = tokens.find((e) => e.who === "B");
  check("A's ticket is issued, as host", tokA?.token === 200 && claims(tokA.body.signature).role_type === 1 && tokA.body.host === true);
  check(
    "B's ticket is issued, as participant, for the same session",
    tokB?.token === 200 && claims(tokB.body.signature).role_type === 0 && tokB.body.topic === tokA?.body.topic,
  );
  const zoom = [...new Set(log.filter((e) => e.zoom).map((e) => `${e.who} ${e.zoom} ${e.status}`))];
  check("the SDK reached Zoom", zoom.length > 0, `${zoom.length} hosts`);
  check(
    "Zoom's answer is shown: joined, or its refusal said",
    (a.joined || Boolean(a.failed)) && (b.joined || Boolean(b.failed)),
    `${a.failed ?? "joined"} | ${b.failed ?? "joined"}`,
  );

  if (a.joined && b.joined) {
    // A real key: the call itself.
    const both = (list) => list.includes("Ada") && list.includes("Grace");
    check("Ada's panel lists both people", await until(pageA, async () => both(await people(pageA)), 30_000), JSON.stringify(await people(pageA)));
    check("Grace's panel lists both people", await until(pageB, async () => both(await people(pageB)), 30_000), JSON.stringify(await people(pageB)));

    const idleFrom = await bytesB();
    await pageB.waitForTimeout(10_000);
    const idle = (await bytesB()) - idleFrom;
    await panelOf(pageA).getByRole("button", { name: "Unmute" }).click();
    await panelOf(pageA).getByRole("button", { name: "Turn camera on" }).click();
    const liveFrom = await bytesB();
    await pageB.waitForTimeout(20_000);
    const live = (await bytesB()) - liveFrom;
    check(
      "with Ada's camera and microphone on, Grace receives them",
      live > 200_000 && live > 20 * Math.max(idle, 1),
      `${Math.round(live / 1024)} KB in 20 s, ${Math.round(idle / 1024)} KB in 10 s before`,
    );
    check(
      "Grace's panel gives Ada's camera a tile",
      await until(pageB, () => panelOf(pageB).locator('[data-person="Ada"] video-player').count().then((n) => n > 0), 45_000),
    );
    if (process.env.SHOTS) {
      await pageA.screenshot({ path: `${process.env.SHOTS}/call-a.png` });
      await pageB.screenshot({ path: `${process.env.SHOTS}/call-b.png` });
    }
    await panelOf(pageB).getByRole("button", { name: "Leave" }).click();
    check(
      "when Grace leaves, Ada's panel lists only Ada",
      await until(pageA, async () => (await people(pageA)).join() === "Ada", 30_000),
      JSON.stringify(await people(pageA)),
    );
    check("and Grace's panel offers Join again", await until(pageB, () => panelOf(pageB).getByRole("button", { name: "Join" }).count().then((n) => n === 1), 15_000));
    await panelOf(pageA).getByRole("button", { name: "Leave" }).click();
  } else if (a.failed) {
    // A made-up key: Zoom said no, and saying no must leave the way open.
    const panelA = panelOf(pageA);
    const joinA = panelA.getByRole("button", { name: "Join" });
    check(
      "after the refusal, Join can be pressed again",
      (await joinA.count()) === 1 && (await joinA.isEnabled()),
      (await panelA.locator("button[type=submit]").textContent())?.trim(),
    );
    await joinA.click();
    const again = await until(
      pageA,
      async () =>
        log.filter((e) => e.who === "A" && e.token).length >= 2 &&
        Boolean(await panelA.locator('[role="alert"]').textContent().catch(() => null)) &&
        (await joinA.isEnabled()),
      90_000,
    );
    check("a second try reaches Zoom again, and is refused again", again);
    if (process.env.SHOTS) {
      await pageA.screenshot({ path: `${process.env.SHOTS}/call-a.png` });
      await pageB.screenshot({ path: `${process.env.SHOTS}/call-b.png` });
    }
  }
  if (process.env.SECRET) check("the secret never reached a browser", !JSON.stringify(log).includes(process.env.SECRET));
  const errors = log.filter((e) => e.console).map((e) => `${e.who}: ${e.console}`);
  if (errors.length) console.log(`  console errors:\n    ${[...new Set(errors)].slice(0, 8).join("\n    ")}`);
} catch (error) {
  check("no exception", false, String(error).slice(0, 300));
} finally {
  await browser.close();
}
process.exit(results.every(Boolean) ? 0 : 1);
