/**
 * A Markdown file: its text, and its preview as GitHub would draw it.
 *
 *   1. it opens as both, side by side, and is drawn: a table, a task list, a
 *      footnote, an alert, code in color, a formula, and a picture of the
 *      workspace's
 *   2. what somebody else types appears in the preview, and what is being
 *      read there stays where it is
 *   3. the preview goes along when the text is scrolled, and the text when
 *      the preview is
 *   4. Ctrl+Shift+V turns to the preview and back; the caret, the place, what
 *      Ctrl+Z takes back and what was typed a moment before are all kept, and
 *      the next Markdown file opens as this one was left
 *   5. Enter goes on with a list and Ctrl+B makes bold; the server stores it,
 *      the other tab sees it, and Ctrl+Z takes back that and nothing else.
 *      Ctrl+B begins and ends what is typed next, and twice does nothing
 *   6. a link to a file opens it here, one to a heading goes there, and one to
 *      nowhere says so; and both sides are where they were after another
 *      file's tab was in front
 *   7. a file written to do harm runs nothing, asks no other site for
 *      anything, covers nothing and takes nobody anywhere
 *   8. in a narrow window there is one at a time, until it is given the room
 *   9. an old version is drawn, or shown as text
 *  10. in a file of 200 KB a key is still on the screen as fast as in a short
 *      one
 *
 *   node e2e/browser/markdown.mjs      # from the repo root, with the stack up
 *   SHOTS=<folder> keeps a picture of each way of looking, light and dark
 */
import { check, finish, openHistory, session, until } from "./collab.mjs";

const { browser, context, pages, create, open, stored, errors, stamp } = await session("markdown");
const [a, b] = pages;
const names = { notes: `notes-${stamp}.md`, plan: `plan-${stamp}.md`, picture: `chart-${stamp}.svg`, hostile: `hostile-${stamp}.md`, long: `long-${stamp}.md` };

const ROWS = 40;
const NOTES = `# Notes

**Bold**, *italic*, ~~gone~~ and a [link to the plan](${names.plan}), to [the end](#the-end), to [nowhere](nowhere.md).

| Sort | Steps |
| :--- | ----: |
| bubble | 100 |

- [x] read it
- [ ] write it

> [!NOTE]
> An alert.

\`\`\`python
def mean(numbers):
    return sum(numbers) / len(numbers)
\`\`\`

The mean is $\\frac{1}{n}\\sum x_i$, with a note[^1].

![A chart](${names.picture})

[^1]: The note itself.

${Array.from({ length: ROWS }, (_, n) => `## Part ${n + 1}\n\nWhat part ${n + 1} says, in a sentence or two of its own.\n`).join("\n")}
## The end

Last words.
`;
const HOSTILE = `<script>window.pwned = "script"</script>
<img src=x onerror="window.pwned = 'onerror'">
<a href="javascript:window.pwned='link'">a script</a> [another](javascript:window.pwned='link')

<style>body { display: none }</style>
<div style="position:fixed;inset:0;background:red" class="fixed inset-0 z-50 bg-black">cover</div>
<svg onload="window.pwned = 'svg'"></svg>
<iframe src="https://evil.example/frame"></iframe>
<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example/meta">
<form action="https://evil.example/form"><input name="password" type="password"><button>go</button></form>
<picture><source srcset="https://evil.example/source.png"><img src="https://evil.example/img.png"></picture>
<details open ontoggle="window.pwned = 'toggle'"><summary>s</summary></details>

$\\href{javascript:window.pwned='math'}{x}$ $\\includegraphics{https://evil.example/math.png}$

![a picture elsewhere](https://evil.example/picture.png)

The last paragraph.
`;

const preview = (page) => page.locator('[data-region="markdown-preview"]:visible');
const drawn = (page, selector) => preview(page).locator(`.markdown-body ${selector}`);
const editor = (page) => page.locator('[data-region="file"] .monaco-editor:visible').first();
const face = (page, name) => page.locator(`[data-region="face-${name}"]:visible`);
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  await a.waitForTimeout(400); // a button pressed just now is still changing color
  await a.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
const isOnScreen = async (locator) => (await locator.count()) > 0 && (await locator.first().isVisible());

/** The number of the line at the top of the editor. */
const topLine = (page) =>
  editor(page).evaluate((root) => {
    const top = root.getBoundingClientRect().top;
    const shown = [...root.querySelectorAll(".line-numbers")].filter((one) => one.getBoundingClientRect().bottom > top + 4);
    return Math.min(...shown.map((one) => Number(one.textContent)));
  });
/** The part of the notes at the top of the preview. */
const topPart = (page) =>
  preview(page).evaluate((root) => {
    const top = root.getBoundingClientRect().top;
    const next = [...root.querySelectorAll("h2")].find((one) => one.getBoundingClientRect().bottom > top);
    return Number(/\d+/.exec(next?.textContent ?? "")?.[0] ?? 0);
  });
const lineOf = (text, words) => text.slice(0, text.indexOf(words)).split("\n").length;
/**
 * Turn the wheel over one side, and wait until neither side moves any more.
 * The text editor goes three lines for a turn, however big a turn it is.
 */
const wheel = async (page, locator, by, turns = 1) => {
  const places = async () => `${await preview(page).locator('[role="region"]').evaluate((one) => one.scrollTop)} ${await topLine(page)}`;
  await locator.hover();
  for (let turn = 0; turn < turns; turn++) await page.mouse.wheel(0, by);
  for (let [before, still] = [await places(), 0]; still < 4; ) {
    await page.waitForTimeout(250);
    const now = await places();
    [before, still] = [now, now === before ? still + 1 : 0];
  }
};

let code = 1;
try {
  for (const page of pages) await page.evaluate(() => localStorage.removeItem("wsfs:face:markdown"));
  await create(names.picture, '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="teal"/></svg>');
  await create(names.plan, "# The plan\n\nFirst this.\n");
  await create(names.notes, NOTES);

  console.log("\nopened");
  await open(a, names.notes);
  check(await until(a, () => isOnScreen(drawn(a, "h1")), 90_000), "it opens with its preview");
  check(await editor(a).isVisible(), "and its text beside it");
  for (const [what, selector] of [
    ["a table", "table td"],
    ["a task list, whose boxes can't be ticked here", 'li input[type="checkbox"][disabled]'],
    ["an alert", ".markdown-alert-note"],
    ["a footnote", "section.footnotes li"],
    ["a formula", ".katex-html .mfrac"],
    ["code in color", "pre .hljs-keyword"],
  ])
    check((await drawn(a, selector).count()) > 0, `${what} is drawn`);
  check(await until(a, () => drawn(a, "img").evaluate((image) => image.naturalWidth === 120)), "a picture of the workspace's is shown");
  check(
    await until(a, async () => (await editor(a).locator(".view-line span[class*=mtk]").evaluateAll((all) => new Set(all.map((one) => getComputedStyle(one).color)).size)) > 1, 20_000),
    "the text is colored as Markdown",
  );
  await shot("both-light");

  console.log("\nsomebody else types");
  await open(b, names.notes);
  await until(b, () => editor(b).isVisible(), 60_000);
  await until(b, () => isOnScreen(drawn(b, "h1")), 60_000);
  await editor(b).locator(".view-lines").click();
  await b.keyboard.press("Control+Home");
  await b.keyboard.press("End");
  await b.keyboard.type(" by both");
  check(await until(a, async () => (await drawn(a, "h1").innerText()) === "Notes by both"), "it is in the preview");
  await wheel(a, preview(a), 1200);
  const read = () => drawn(a, "h2").nth(9).evaluate((one) => one.getBoundingClientRect().top);
  const before = await read();
  await b.keyboard.press("Enter");
  await b.keyboard.press("Enter");
  await b.keyboard.type("A paragraph above what is being read.", { delay: 10 });
  check(await until(a, async () => (await drawn(a, "p").first().innerText()).startsWith("A paragraph above")), "a paragraph above what is being read is drawn");
  await a.waitForTimeout(500);
  check(Math.abs((await read()) - before) < 3, "and what is being read hasn't moved", `${Math.round((await read()) - before)} px`);

  console.log("\nscrolled");
  await wheel(a, preview(a), -20_000);
  await wheel(a, editor(a), 120, 20);
  const text = await stored(names.notes);
  const isTogether = async () => {
    const [line, part] = [await topLine(a), await topPart(a)];
    const expected = lineOf(text, `## Part ${part}\n`);
    return { ok: part > 1 && Math.abs(line - expected) <= 5, detail: `line ${line} of the text, part ${part} (line ${expected}) of the preview` };
  };
  const down = await isTogether();
  check(down.ok, "the preview goes along with the text", down.detail);
  await wheel(a, preview(a), 900);
  const further = await isTogether();
  check(further.ok && (await topPart(a)) > Number(/part (\d+)/.exec(down.detail)[1]), "and the text with the preview", further.detail);
  const resting = await topLine(a);
  await a.waitForTimeout(1000);
  check((await topLine(a)) === resting, "and both then stay where they are");

  console.log("\nturned over");
  await editor(a).locator(".view-line", { hasText: "## Part" }).nth(2).click();
  await a.keyboard.press("End");
  const [placed, partBefore] = [await topLine(a), await topPart(a)];
  await a.keyboard.type(" Typed");
  await a.keyboard.press("Control+Shift+KeyV");
  check((await preview(a).isVisible()) && !(await isOnScreen(editor(a))), "Ctrl+Shift+V leaves the preview alone on the screen");
  check(await a.evaluate(() => document.activeElement?.getAttribute("role") === "region" && document.activeElement.closest('[data-region="markdown-preview"]') !== null), "with the keyboard in it");
  check(Math.abs((await topPart(a)) - partBefore) <= 1, "at the same place", `part ${partBefore}, then ${await topPart(a)}`);
  check(await until(a, async () => (await stored(names.notes)).match(/^## Part \d+ Typed$/m), 20_000), "what was typed just before is stored");
  await shot("preview-light");
  await a.keyboard.press("Control+Shift+KeyV");
  check((await editor(a).isVisible()) && (await isOnScreen(preview(a))), "again, and both are back");
  check((await topLine(a)) === placed, "the text where it was", `line ${placed}, then ${await topLine(a)}`);
  await a.keyboard.type(" more");
  check(await until(a, async () => (await stored(names.notes)).match(/^## Part \d+ Typed more$/m), 20_000), "the caret where it was");
  await a.keyboard.press("Control+z");
  await a.keyboard.press("Control+z");
  check(await until(a, async () => !(await stored(names.notes)).includes("Typed"), 20_000), "and Ctrl+Z takes back what was typed before turning");
  await a.keyboard.press("Control+f");
  const search = editor(a).locator(".find-widget.visible textarea").first();
  await search.waitFor({ timeout: 10_000 });
  await a.keyboard.press("Control+Shift+KeyV");
  await a.waitForTimeout(500);
  check((await editor(a).isVisible()) && (await isOnScreen(preview(a))), "in a field Ctrl+Shift+V turns nothing, and pastes");
  await a.keyboard.press("Escape");
  await face(a, "text").click();
  check((await editor(a).isVisible()) && !(await isOnScreen(preview(a))), "the text can be alone too");
  check((await face(a, "text").getAttribute("aria-pressed")) === "true", "and the button says so");
  await shot("text-light");
  await open(a, names.plan);
  check(await until(a, async () => (await editor(a).innerText()).includes("First"), 30_000), "another Markdown file opens");
  check((await face(a, "text").getAttribute("aria-pressed")) === "true" && !(await isOnScreen(preview(a))), "as the last was left");
  await face(a, "both").click();
  check(await until(a, () => isOnScreen(drawn(a, "h1"))), "and shows both when asked");

  console.log("\nwritten");
  await editor(a).locator(".view-lines").click();
  await a.keyboard.press("Control+End");
  await a.keyboard.type("\n- [x] one");
  await a.keyboard.press("Enter");
  await a.keyboard.type("two");
  check(await until(a, async () => (await stored(names.plan)).endsWith("- [x] one\n- [ ] two"), 20_000), "Enter goes on with the list, and the server has it");
  check(await until(a, async () => (await drawn(a, "li").count()) === 2), "both items are drawn");
  await a.keyboard.press("Enter");
  await a.keyboard.press("Tab");
  check(await until(a, async () => /two\n +- \[ \] $/.test(await stored(names.plan)), 20_000), "Tab puts the next one under it");
  await a.keyboard.press("Enter");
  check(await until(a, async () => (await stored(names.plan)).endsWith("- [ ] two\n"), 20_000), "Enter on an empty item ends it");
  await a.keyboard.type("strong");
  await a.keyboard.press("Control+Shift+ArrowLeft");
  await a.keyboard.press("Control+b");
  check(await until(a, async () => (await stored(names.plan)).endsWith("\n**strong**"), 20_000), "Ctrl+B makes it bold, and the server has it");
  await open(b, names.plan);
  check(await until(b, async () => (await drawn(b, "strong").innerText()) === "strong", 30_000), "and the other tab");
  await a.keyboard.press("Control+z");
  check(await until(a, async () => (await stored(names.plan)).endsWith("\nstrong"), 20_000), "Ctrl+Z takes the marks off again, and only them");
  await a.keyboard.press("End");
  await a.keyboard.press("Enter");
  await a.keyboard.type("say ");
  await a.keyboard.press("Control+b");
  await a.keyboard.type("hello");
  await a.keyboard.press("Control+b");
  await a.keyboard.type(" here now");
  check(await until(a, async () => (await stored(names.plan)).endsWith("\nsay **hello** here now"), 20_000), "Ctrl+B begins what is bold, and ends it", JSON.stringify((await stored(names.plan)).slice(-40)));
  for (let presses = 0; presses < " here now".length; presses += 1) await a.keyboard.press("ArrowLeft");
  await a.keyboard.press("Control+b");
  await a.keyboard.press("Control+b");
  await a.keyboard.type("!");
  check(await until(a, async () => (await stored(names.plan)).endsWith("\nsay **hello**! here now"), 20_000), "Ctrl+B twice leaves all as it was, and what is after it", JSON.stringify((await stored(names.plan)).slice(-40)));

  console.log("\nlinks");
  await open(a, names.notes);
  await face(a, "both").click();
  await wheel(a, editor(a), 300, 10);
  const place = async () => `line ${await topLine(a)}, part ${await topPart(a)}`;
  const left = await place();
  await open(a, names.plan);
  await a.waitForTimeout(1000);
  await open(a, names.notes);
  await a.waitForTimeout(1500);
  check((await place()) === left && !left.startsWith("line 1,"), "behind another file's tab it keeps its place, on both sides", `${left}; then ${await place()}`);
  await wheel(a, preview(a), -20_000);
  const address = a.url();
  await drawn(a, "a").filter({ hasText: "nowhere" }).click();
  check(await until(a, () => isOnScreen(a.locator('[data-region="markdown-notice"]:visible'))), "one to no file says so");
  await drawn(a, "a").filter({ hasText: "the end" }).click();
  check(await a.evaluate(() => document.activeElement?.textContent === "The end"), "one to a heading goes there");
  await wheel(a, preview(a), -20_000);
  await drawn(a, "a").filter({ hasText: "link to the plan" }).click();
  check(await until(a, async () => (await drawn(a, "h1").innerText()) === "The plan"), "one to a file opens it");
  check(a.url() === address && context.pages().length === 2, "and the page has gone nowhere");

  console.log("\na file written to do harm");
  const asked = [];
  context.on("request", (request) => new URL(request.url()).hostname.endsWith("evil.example") && asked.push(request.url()));
  await create(names.hostile, HOSTILE);
  await open(a, names.hostile);
  check(await until(a, () => isOnScreen(drawn(a, "p").filter({ hasText: "The last paragraph." })), 30_000), "it is drawn to its end");
  for (const link of await drawn(a, "a").filter({ hasText: /^(a script|another)$/ }).all()) await link.click({ timeout: 2000 }).catch(() => {});
  await a.waitForTimeout(1500);
  check((await a.evaluate(() => window.pwned)) === undefined, "nothing in it ran", String(await a.evaluate(() => window.pwned)));
  check(asked.length === 0, "no other site was asked for anything", asked.join(" "));
  check(a.url() === address && context.pages().length === 2, "it led nowhere");
  check((await drawn(a, "form, input:not([disabled]), button, iframe, style, script, object, embed, base, meta, picture, source, svg, [style*=position], .fixed").count()) === 0, "nothing of the kind is in the page");
  check(await editor(a).isVisible() && (await a.evaluate(() => {
    const { top, left, width, height } = document.querySelector('[data-region="file-toolbar"]').getBoundingClientRect();
    return document.elementFromPoint(left + width / 2, top + height / 2)?.closest('[data-region="file-toolbar"]') !== null;
  })), "and it covers nothing");
  const elsewhere = drawn(a, "a.remote-picture").filter({ hasText: "a picture elsewhere" });
  check(((await elsewhere.getAttribute("rel")) ?? "").includes("noreferrer") && (await elsewhere.getAttribute("target")) === "_blank", "a picture of another site's is a link to it");
  await shot("hostile");

  console.log("\nan old version");
  await open(a, names.plan);
  await openHistory(a);
  const dialog = a.locator('[role="dialog"]');
  const old = dialog.locator('[data-region="preview"] .markdown-body h1');
  await dialog.locator('[data-region="version"]').last().click();
  check(await until(a, async () => (await old.innerText()) === "The plan", 30_000), "is drawn");
  await shot("version");
  await dialog.locator('[data-region="as-text"]').check();
  check(await until(a, () => dialog.locator('[data-region="preview"] .monaco-editor').isVisible(), 15_000), "or is its text");
  await a.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 10_000 });

  console.log("\ndark, and narrow");
  await open(a, names.notes);
  await until(a, () => isOnScreen(drawn(a, "h1")));
  await wheel(a, preview(a), -20_000);
  const inkOf = () => drawn(a, "h1").evaluate((one) => getComputedStyle(one).color);
  const light = await inkOf();
  await a.evaluate(() => localStorage.setItem("mode-watcher-mode", "dark"));
  await a.reload({ waitUntil: "domcontentloaded" });
  await open(a, names.notes);
  check(await until(a, () => isOnScreen(drawn(a, "h1")), 90_000), "it is drawn after a reload");
  check((await inkOf()) !== light, "in the dark its ink is another", `${light}, ${await inkOf()}`);
  await until(a, () => drawn(a, "img").evaluate((image) => image.naturalWidth === 120));
  await a.waitForTimeout(1500);
  await shot("both-dark");
  await face(a, "drawn").click();
  await shot("preview-dark");
  await face(a, "both").click();
  await a.setViewportSize({ width: 900, height: 900 });
  await a.reload({ waitUntil: "domcontentloaded" });
  await open(a, names.notes);
  await until(a, () => editor(a).isVisible(), 90_000);
  check(await until(a, async () => (await face(a, "both").count()) === 0), "with no room for both there are two buttons");
  check((await editor(a).isVisible()) && !(await isOnScreen(preview(a))), "the text is shown");
  const rightOf = (name) => a.locator(`[data-region="${name}"]`).first().evaluate((one) => one.getBoundingClientRect().right);
  check(
    // Not before the file is synced: what the row says until then is longer.
    await until(a, async () => (await rightOf("maximize")) <= (await rightOf("file-toolbar"))),
    "and every button above it is in the panel",
    `the last ends at ${await rightOf("maximize")}, the panel at ${await rightOf("file-toolbar")}`,
  );
  await shot("narrow-text-dark");
  await face(a, "drawn").click();
  check((await until(a, () => isOnScreen(drawn(a, "h1")))) && !(await isOnScreen(editor(a))), "or the preview");
  await shot("narrow-preview-dark");
  await a.locator('[data-region="maximize"]:visible').click();
  check(await until(a, async () => (await editor(a).isVisible()) && (await isOnScreen(preview(a)))), "given the whole window it has room, and both are");

  console.log("\na long file");
  const paragraph = "Some **bold** words, `code`, a [link](https://example.com) and $x^2$, over and over, as a long file has them.\n\n";
  await create(names.long, `# Long\n\n${Array.from({ length: 1700 }, (_, n) => (n % 20 ? paragraph : `## Part ${n / 20 + 1}\n\n`)).join("")}`);
  /** How long each of 40 keys takes to be on the screen, in ms: the middle one, and the slowest. */
  const typed = async (name) => {
    await open(b, name);
    await until(b, () => isOnScreen(drawn(b, "h1")), 60_000);
    await b.waitForTimeout(3000);
    await editor(b).locator(".view-lines").click({ position: { x: 5, y: 5 } });
    await b.keyboard.press("Control+Home");
    await b.keyboard.press("End");
    await b.evaluate(() => {
      if (window.keys) return void (window.keys.length = 0);
      window.keys = [];
      window.addEventListener("keydown", () => {
        const at = performance.now();
        requestAnimationFrame(() => setTimeout(() => window.keys.push(performance.now() - at)));
      }, { capture: true });
    });
    await b.keyboard.type("abcdefghij".repeat(4), { delay: 100 });
    await b.waitForTimeout(500);
    const taken = (await b.evaluate(() => window.keys)).sort((x, y) => x - y);
    return { middle: Math.round(taken[taken.length >> 1]), slowest: Math.round(taken.at(-1)) };
  };
  const short = await typed(names.plan);
  const long = await typed(names.long);
  console.log(`  a key is on the screen in ${short.middle} ms (at most ${short.slowest}) in a short file, ${long.middle} ms (at most ${long.slowest}) in one of 200 KB`);
  check(long.middle < short.middle + 50, "typing in it is no slower");
  check(await until(b, async () => (await drawn(b, "h1").innerText()).includes("abcdefghij".repeat(4)), 30_000), "and its preview keeps up");

  /**
   * MONACO'S OWN, IN A LONG FILE OF ANY KIND, a `.py` too: its worker for
   * colors loses count when a line is added before the first colors are back
   * (`TextMateWorkerTokenizerController`), and says one of these two for each
   * piece after it. The text is not touched.
   */
  const isLostColor = (error) => /Cannot read properties of null \(reading 'parent'\)|Cannot set null\/undefined state/.test(error);
  const ours = errors.filter((error) => !isLostColor(error));
  if (ours.length < errors.length) console.log(`  (Monaco lost count of its colors: ${errors.length - ours.length} errors)`);
  check(ours.length === 0, "no page reported an error of the app's", ours.join("; "));
  code = finish();
} catch (error) {
  console.error(error);
  await shot("failure").catch(() => {});
} finally {
  await browser.close();
}
process.exit(code);
