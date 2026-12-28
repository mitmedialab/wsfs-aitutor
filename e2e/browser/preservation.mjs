/**
 * Does typing survive everything that happens to it, and only once?
 *
 * Each scenario types known lines into a file under some hazard, then checks
 * the editor -- and a FRESH browser signed in as the same person, which has
 * none of this machine's local copies -- holds exactly those lines.
 *
 *   ROUNDS=3 node e2e/browser/preservation.mjs         # every scenario, 3 times
 *   ONLY=reload,offline node e2e/browser/preservation.mjs
 *
 * Expects the dev app on :5173 (`./dev.sh`); enrolls a fresh user per scenario.
 */
import { launch, newContext, enroll, enter, openFile, editorText, APP } from "./agent.mjs";

const FILE = "main.py";
const ACTIVITY = "week-1-python";
const lines = (tag, n, from = 0) =>
  Array.from({ length: n }, (_, i) => `${tag}${String(from + i).padStart(2, "0")} some typed words ${from + i}`);

const signIn = async (context, email) => {
  const p = await context.newPage();
  await p.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, { waitUntil: "domcontentloaded", timeout: 90_000 });
  await p.waitForTimeout(1500);
  await p.close();
};
const freshUser = async (browser) => {
  const email = `keep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.edu`;
  const context = await newContext(browser);
  await signIn(context, email);
  enroll(email);
  return { context, email };
};
const troubles = new WeakMap();
const noted = (context, line) => troubles.set(context, [...(troubles.get(context) ?? []), line].slice(-12));
const open = async (context, email) => {
  const page = await enter(context, { email, activity: ACTIVITY });
  page.on("console", (m) => { if (m.type() === "error" && !/WebSocket connection to/.test(m.text())) noted(context, "console: " + m.text().slice(0, 200)); });
  page.on("pageerror", (e) => noted(context, "pageerror: " + String(e).slice(0, 200)));
  await page.waitForTimeout(2500);
  await openFile(page, FILE);
  await page.waitForTimeout(3500);
  return page;
};
const focus = async (page) => page.locator(".monaco-editor").last().click();
const type = async (page, rows, delay = 30) => {
  for (const row of rows) { await page.keyboard.type(row, { delay }); await page.keyboard.press("Enter"); }
};
const clear = async (page) => { await page.keyboard.press("Control+A"); await page.keyboard.press("Delete"); };
const held = async (page) => (await editorText(page)).split("\n").filter((l) => l.length);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What a different machine sees: a new browser profile, same person. */
const elsewhere = async (browser, email) => {
  const context = await newContext(browser);
  await signIn(context, email);
  const page = await open(context, email);
  const text = await held(page);
  await context.close();
  return text;
};

const scenarios = {
  /** The backend is slow to answer while somebody types: what a save says comes back into a text that has moved on. */
  race: async (browser) => {
    const { context, email } = await freshUser(browser);
    await context.route(/\/(transactions|documents\/[^/]+)$/, async (route) => {
      await new Promise((r) => setTimeout(r, 250));
      await route.continue();
    });
    const page = await open(context, email);
    const rows = lines("race", 14);
    await focus(page); await clear(page); await type(page, rows, 25);
    await page.waitForTimeout(5000);
    const local = await held(page);
    return { expect: rows, local, remote: await elsewhere(browser, email), context, page };
  },

  /** Reload the page right after the last keystroke, before any store could go. */
  reload: async (browser) => {
    const { context, email } = await freshUser(browser);
    const page = await open(context, email);
    const rows = lines("reload", 8);
    await focus(page); await clear(page); await type(page, rows, 20);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    await openFile(page, FILE); await page.waitForTimeout(6000);
    const local = await held(page);
    return { expect: rows, local, remote: await elsewhere(browser, email), context, page };
  },

  /** Close the tab immediately after typing; reopen the file in a new tab. */
  closeTab: async (browser) => {
    const { context, email } = await freshUser(browser);
    const page = await open(context, email);
    const rows = lines("close", 8);
    await focus(page); await clear(page); await type(page, rows, 20);
    await page.close();
    const again = await open(context, email);
    await again.waitForTimeout(4000);
    const local = await held(again);
    return { expect: rows, local, remote: await elsewhere(browser, email), context, page: again };
  },

  /** Lose the whole network mid-typing, keep typing, get it back. */
  offline: async (browser) => {
    const { context, email } = await freshUser(browser);
    const page = await open(context, email);
    const first = lines("off", 6), second = lines("off", 6, 6), third = lines("off", 6, 12);
    await focus(page); await clear(page); await type(page, first, 20);
    await page.waitForTimeout(3000);
    await context.setOffline(true);
    await type(page, second, 20);
    await page.waitForTimeout(6000);
    await context.setOffline(false);
    await page.waitForTimeout(4000);
    await type(page, third, 20);
    await page.waitForTimeout(12000);
    const local = await held(page);
    return { expect: [...first, ...second, ...third], local, remote: await elsewhere(browser, email), context, page };
  },

  /** Only the saving route is down for a while; the room stays up. */
  serverDown: async (browser) => {
    const { context, email } = await freshUser(browser);
    const page = await open(context, email);
    let blocked = true;
    await context.route(/\/backend\/wsfs\/workspaces\/[^/]+\/(transactions|documents\/.*)$/, async (route) =>
      blocked ? route.abort("connectionfailed") : route.continue());
    const first = lines("srv", 8), second = lines("srv", 8, 8);
    await focus(page); await clear(page); await type(page, first, 20);
    await page.waitForTimeout(6000);
    blocked = false;
    await type(page, second, 20);
    await page.waitForTimeout(12000);
    const local = await held(page);
    return { expect: [...first, ...second], local, remote: await elsewhere(browser, email), context, page };
  },

  /** Two tabs, same person, same file, taking turns. */
  twoTabs: async (browser) => {
    const { context, email } = await freshUser(browser);
    const a = await open(context, email);
    const b = await open(context, email);
    const fromA = lines("A", 6), fromB = lines("B", 6);
    await focus(a); await clear(a); await type(a, fromA, 25);
    await a.waitForTimeout(4000);
    await focus(b); await b.keyboard.press("Control+End"); await type(b, fromB, 25);
    await b.waitForTimeout(6000);
    const local = await held(a), other = await held(b);
    const expect = [...fromA, ...fromB];
    return { expect, local, remote: await elsewhere(browser, email), other, context, page: a };
  },

  /** Switch to another file mid-typing and come back. */
  switchFile: async (browser) => {
    const { context, email } = await freshUser(browser);
    const page = await open(context, email);
    // Somewhere to switch to: the seed's activity has one file.
    await page.locator("input.picker").setInputFiles({ name: "other.py", mimeType: "text/x-python", buffer: Buffer.from("# another file\n") });
    await page.waitForFunction(
      (name) => [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some((el) => el.getAttribute("aria-label") === name),
      "other.py",
      { timeout: 30_000 },
    );
    await openFile(page, FILE);
    const first = lines("sw", 6), second = lines("sw", 6, 6);
    await focus(page); await clear(page); await type(page, first, 20);
    await openFile(page, "other.py"); await page.waitForTimeout(2500);
    await openFile(page, FILE); await page.waitForTimeout(2500);
    await focus(page); await page.keyboard.press("Control+End"); await type(page, second, 20);
    await page.waitForTimeout(6000);
    const local = await held(page);
    return { expect: [...first, ...second], local, remote: await elsewhere(browser, email), context, page };
  },
};

const only = process.env.ONLY?.split(",").filter(Boolean);
const rounds = Number(process.env.ROUNDS ?? 1);
const browser = await launch();
let failures = 0;
for (let round = 1; round <= rounds; round++) {
  for (const [name, run] of Object.entries(scenarios)) {
    if (only && !only.includes(name)) continue;
    const started = Date.now();
    try {
      const { expect, local, remote, other, context, page } = await run(browser);
      const ok = same(local, expect) && same(remote, expect) && (other === undefined || same(other, expect));
      if (!ok) failures++;
      console.log(`${ok ? "  ok  " : "  FAIL"} ${name.padEnd(11)} round ${round}  (${((Date.now() - started) / 1000).toFixed(0)}s)`);
      if (!ok) {
        const show = (label, got) => console.log(`         ${label}: ${got.length} lines; ${same(got, expect) ? "exact" : "differs: " + JSON.stringify(got.filter((l) => !expect.includes(l)).slice(0, 4)) + (got.length !== expect.length ? ` (${got.length} vs ${expect.length})` : "")}`);
        show("editor", local); show("fresh browser", remote); if (other) show("other tab", other);
        await page.waitForTimeout(4000);
        show("editor 4s later", await held(page));
        const banner = (await page.locator("[data-region], .banner, [role=alert]").allInnerTexts().catch(() => [])).join(" | ").replace(/\s+/g, " ").slice(0, 200);
        if (banner) console.log(`         on screen: ${banner}`);
        const tabs = await page.locator(".dv-tab").allInnerTexts().catch(() => []);
        const editors = await page.locator(".monaco-editor").count().catch(() => -1);
        console.log(`         tabs: ${JSON.stringify(tabs)}; editors in DOM: ${editors}; url: ${page.url().slice(0, 80)}`);
        (troubles.get(context) ?? []).forEach((line) => console.log(`         ${line}`));
        const shot = `${process.env.SHOTS ?? "/tmp"}/preservation-${name}-r${round}.png`;
        await page.screenshot({ path: shot, fullPage: false }).then(() => console.log(`         screenshot: ${shot}`)).catch(() => {});
      }
      await context.close();
    } catch (reason) {
      failures++;
      console.log(`  FAIL ${name.padEnd(11)} round ${round}  threw: ${String(reason).split("\n")[0].slice(0, 160)}`);
    }
  }
}
await browser.close();
console.log(failures ? `\n${failures} failure(s)` : "\nall scenarios passed");
process.exit(failures ? 1 : 0);
