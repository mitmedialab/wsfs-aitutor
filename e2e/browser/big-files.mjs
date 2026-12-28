/**
 * What a big file costs the person who opens and types in it, in numbers:
 * how long it takes to open and to take a key, how long each key takes to be
 * drawn, for how long the page is held up, and how big the requests are that a
 * save makes. That what is typed gets there is `service-away.mjs`'s `big`.
 *
 *   node e2e/browser/big-files.mjs
 *   SIZES=0.01,1,5 node e2e/browser/big-files.mjs     # MB
 */
import { launch } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const KEYS = 80;
const part = (list, of) => list.toSorted((x, y) => x - y)[Math.min(list.length - 1, Math.floor(list.length * of))] ?? 0;
const ms = (list) => `half within ${Math.round(part(list, 0.5))} ms, 95% within ${Math.round(part(list, 0.95))} ms, the slowest ${Math.round(Math.max(0, ...list))} ms`;
const kB = (bytes) => `${(bytes / 1000).toFixed(1)} kB`;

for (const mb of (process.env.SIZES ?? "0.01,1,5").split(",").map(Number)) {
  console.log(`\n${mb} MB`);
  const browser = await launch();
  try {
    const { pages, create, stored, open } = await session("bigfile", { tabs: 1, browser });
    const [page] = pages;
    const name = "big.txt";
    const body = "a line of forty characters, and no more\n".repeat(Math.round(mb * 25_000));
    check((await create(name, body)) === 200, "the file is made");
    await page.waitForTimeout(2000);
    const requests = [];
    page.on("requestfinished", async (request) => {
      if (!request.url().includes("/backend/")) return;
      const sizes = await request.sizes().catch(() => undefined);
      const path = new URL(request.url()).pathname.replace(/^.*\/workspaces\/[^/]+\//, "").replace(/[0-9a-f-]{36}/g, "*");
      const { op } = request.method() === "POST" && path === "transactions" ? JSON.parse(request.postData() ?? "{}") : {};
      requests.push({ what: `${request.method()} ${path}${op ? ` (${op})` : ""}`, up: sizes?.requestBodySize ?? 0, down: sizes?.responseBodySize ?? 0, took: request.timing().responseEnd });
    });
    const report = (when) => {
      const by = Map.groupBy(requests.splice(0), ({ what }) => what);
      for (const [what, all] of by)
        console.log(`        ${when}: ${what}, ${all.length} times: ${kB(part(all.map(({ up }) => up), 0.5))} up, ${kB(part(all.map(({ down }) => down), 0.5))} down, half within ${Math.round(part(all.map(({ took }) => took), 0.5))} ms`);
    };
    let frames = { sent: 0, received: 0 };
    page.on("websocket", (socket) => {
      if (!socket.url().includes("/collaboration")) return;
      socket.on("framesent", ({ payload }) => (frames.sent += payload.length));
      socket.on("framereceived", ({ payload }) => (frames.received += payload.length));
    });

    const began = Date.now();
    await open(page, name);
    const lines = page.locator('[data-region="file"] .monaco-editor .view-lines').first();
    await until(page, async () => (await lines.innerText()).includes("forty"), 60_000);
    const shown = Date.now() - began;
    await page.locator('[data-region="file"] .monaco-editor').first().click();
    await page.keyboard.press("Control+Home");
    // It takes no key before its document is here.
    await until(page, async () => {
      await page.keyboard.type("x");
      await page.waitForTimeout(100);
      return (await lines.innerText()).startsWith("x");
    }, 60_000);
    console.log(`        shown ${shown} ms after the click, and takes a key ${Date.now() - began} ms after it`);
    await page.waitForTimeout(6000);
    report("opening");
    console.log(`        opening: ${kB(frames.sent)} to the documents' host and ${kB(frames.received)} from it`);
    frames = { sent: 0, received: 0 };

    // From the key to the frame that has it.
    await page.evaluate(() => {
      const keys = (window.__keys = []);
      window.__held = [];
      new PerformanceObserver((list) => window.__held.push(...list.getEntries().map(({ duration }) => duration))).observe({ type: "longtask" });
      window.addEventListener("keydown", (event) => requestAnimationFrame(() => setTimeout(() => keys.push(performance.now() - event.timeStamp))), { capture: true });
    });
    await page.keyboard.press("Control+Home");
    for (let n = 0; n < KEYS; n++) await page.keyboard.type(n % 6 === 5 ? " " : "w", { delay: 90 });
    await page.waitForTimeout(3000);
    const { keys, held } = await page.evaluate(() => ({ keys: window.__keys, held: window.__held }));
    console.log(`        ${keys.length} keys, one every 90 ms: drawn ${ms(keys)}`);
    console.log(`        the page was held up for more than 50 ms ${held.length} times: ${ms(held)}`);
    await page.waitForTimeout(5000);
    report("typing");
    console.log(`        typing: ${kB(frames.sent)} to the documents' host and ${kB(frames.received)} from it`);
    check(await until(page, async () => (await stored(name))?.includes("wwwww wwwww"), 60_000), "what was typed is stored");
  } catch (reason) {
    check(false, `${mb} MB ran to its end`, String(reason).split("\n")[0]);
  } finally {
    await browser.close();
  }
}
process.exit(finish());
