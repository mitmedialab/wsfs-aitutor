/**
 * What a classmate's save costs everybody else: three people have one file
 * open, one of them types and pauses SAVES times, and each of the other two
 * pages' requests to the backend are counted by their path, with the bytes of
 * the answers. Measures, and checks only that everybody has all of it after.
 *
 *   node e2e/browser/save-cost.mjs
 *   SAVES=10 SIZES=2,200 node e2e/browser/save-cost.mjs     # kB of the file
 */
import { launch } from "./agent.mjs";
import { check, finish, until } from "./collab.mjs";
import { classmates, screen } from "./people.mjs";

const SAVES = Number(process.env.SAVES ?? 10);
/** What stands for a path: ids by what they are of. */
const shapeOf = (url) => {
  const { pathname, search } = new URL(url);
  return pathname.replace(/^\/backend(\/wsfs)?/, "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "*") + search.replace(/=[^&]*/g, "=*");
};

for (const kb of (process.env.SIZES ?? "2,200").split(",").map(Number)) {
  const browser = await launch();
  try {
    // Nothing of theirs is routed: a page's own requests, as they are.
    const { people, ask, entry, stored } = await classmates(browser, `cost${kb}`, ["ada", "ben", "cyd"], { isCuttable: false, height: 1000 });
    const [ada, ...others] = people;
    // Not by `insertText`, which goes in as typing: 50 kB took 43 s, and 200 kB the tab. A paste of that takes no time.
    const row = "# a line of forty characters, and no more\n";
    const v7 = (at) => at.toString(16).padStart(12, "0").replace(/^(.{8})(.{4})$/, "$1-$2") + crypto.randomUUID().slice(13).replace(/^-4/, "-7");
    const { content_version } = (await ask("initialize", { outbox: [] })).entries.find((one) => one.id === entry);
    const content = { type: "text", content: row.repeat(Math.round((kb * 1000) / row.length)) };
    const answer = await ask("transactions", { op: "write", transaction: v7(Date.now()), id: entry, content_version, content });
    if (answer.rejected) throw new Error(`the text was refused: ${JSON.stringify(answer)}`);
    const isSame = async () => {
      const text = await stored();
      // As far down as the window goes: what is typed is at the top.
      const top = text.split("\n").slice(0, 10).join("\n");
      for (const { page } of people) if (!(await screen(page)).startsWith(top)) return false;
      return text.length >= kb * 900;
    };
    if (!(await until(ada.page, isSame, 60_000))) throw new Error("the file never said how it starts");
    await ada.page.waitForTimeout(10_000);

    let isCounting = true;
    const seen = others.map(({ page }) => {
      const byPath = new Map();
      page.on("requestfinished", async (request) => {
        if (!isCounting || !request.url().includes("/backend/")) return;
        const key = `${request.method()} ${shapeOf(request.url())}`;
        const one = byPath.get(key) ?? { requests: 0, bytes: 0 };
        byPath.set(key, one);
        one.requests += 1;
        const sizes = await request.sizes().catch(() => undefined);
        one.bytes += sizes ? sizes.responseBodySize + sizes.responseHeadersSize : 0;
      });
      return byPath;
    });
    const saves = ada.sent.size;
    await ada.page.locator('[data-region="file"] .monaco-editor').first().click();
    await ada.page.keyboard.press("Control+Home");
    for (let n = 0; n < SAVES; n++) {
      await ada.page.keyboard.type(`# w${n} `, { delay: 40 });
      await ada.page.waitForTimeout(3000);
    }
    check(await until(ada.page, isSame, 30_000), `${kb} kB: everybody has it all`);
    await ada.page.waitForTimeout(3000);
    isCounting = false;
    console.log(`        ${ada.sent.size - saves} saves of a file of ${(await stored()).length} characters`);
    seen.forEach((byPath, n) => {
      console.log(`        ${others[n].name}:`);
      for (const [key, { requests, bytes }] of [...byPath].sort(([, x], [, y]) => y.requests - x.requests))
        console.log(`          ${key}: ${requests} requests, ${(requests / SAVES).toFixed(1)} a save, ${bytes} bytes, ${Math.round(bytes / SAVES)} a save`);
      const all = [...byPath.values()].reduce((sum, one) => ({ requests: sum.requests + one.requests, bytes: sum.bytes + one.bytes }), { requests: 0, bytes: 0 });
      console.log(`          in all ${(all.requests / SAVES).toFixed(1)} requests and ${Math.round(all.bytes / SAVES)} bytes a save`);
    });
  } catch (reason) {
    check(false, `${kb} kB ran to its end`, String(reason).split("\n")[0]);
  } finally {
    await browser.close();
  }
}
process.exit(finish());
