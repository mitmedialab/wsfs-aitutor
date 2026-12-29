/**
 * Driving the real app from a coding agent.
 *
 * `lib.mjs` next door signs a person in through the login form and opens the
 * workspace by its link, which is the right shape for the load harness it was
 * written for. This is the other shape: get an agent into ONE known workspace
 * in as few moves as possible, then let it use the thing -- open a file, run
 * code, ask the tutor -- and read back what a person would see.
 *
 * Everything here is selectors and waits that were arrived at by watching the
 * app fail. See DRIVING-THE-APP.md for the reasoning; the short version is in
 * the comments below, at the line each one saves you from.
 */
import { chromium, webkit } from "playwright-core";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const APP = process.env.APP ?? "http://localhost:5173";

/**
 * The first line of every script's log: which code it was run against. The app
 * doesn't say, so whoever serves it does (`SERVED_COMMIT`); `served.mjs` checks it.
 */
console.log(`${APP}, serving ${process.env.SERVED_COMMIT ?? "nobody said which commit (SERVED_COMMIT)"}`);

/**
 * Context options that record every page as a video, when `VIDEO` names a
 * directory: one `.webm` per page, written when its context closes. Spread
 * into any `browser.newContext` a script makes itself; {@link newContext}
 * already does.
 *
 *   VIDEO=/some/dir SLOW=150 node e2e/browser/json-dual-editing.mjs
 *
 * `SLOW` (milliseconds) waits before each browser action, so a person
 * watching can follow along; it is read by {@link launch}.
 */
export const recording = (viewport = { width: 1500, height: 1000 }) =>
  process.env.VIDEO ? { recordVideo: { dir: process.env.VIDEO, size: viewport } } : {};

/**
 * FOUND, NOT HARDCODED. Playwright caches a browser per build number and per
 * architecture -- this container has `chromium-1234/chrome-linux` and
 * `chromium-1243/chrome-linux-arm64` side by side -- so a literal path is a
 * one-line breakage the next time the cache is refreshed. Newest build wins.
 */
export const chromePaths = () => {
  if (process.env.CHROME) return [process.env.CHROME];
  const root = `${process.env.HOME}/.cache/ms-playwright`;
  const newestFirst = (pattern) =>
    fs
      .readdirSync(root)
      .filter((d) => pattern.test(d))
      .sort((a, b) => Number(b.split("-").at(-1)) - Number(a.split("-").at(-1)));
  const found = [];
  for (const build of newestFirst(/^chromium-\d+$/))
    for (const inner of ["chrome-linux/chrome", "chrome-linux-arm64/chrome"])
      if (fs.existsSync(path.join(root, build, inner))) found.push(path.join(root, build, inner));
  // The headless shell needs far fewer system libraries (no cairo, no gtk),
  // so it still starts in a container where the full browser cannot.
  for (const build of newestFirst(/^chromium_headless_shell-\d+$/))
    for (const inner of [
      "chrome-headless-shell-linux64/chrome-headless-shell",
      "chrome-headless-shell-linux-arm64/chrome-headless-shell",
    ])
      if (fs.existsSync(path.join(root, build, inner))) found.push(path.join(root, build, inner));
  if (found.length === 0) throw new Error(`no cached chromium under ${root} -- set CHROME=/path/to/chrome`);
  return found;
};

export const chromePath = () => chromePaths()[0];

/**
 * `BROWSER=webkit` runs a script in Safari's engine instead. Get it with
 * `npx playwright-core install webkit` and `sudo npx playwright-core
 * install-deps webkit` in `e2e/`. Playwright's builds of it for Linux are not
 * Safari itself, but they are the same engine and refuse what it refuses: a
 * secure cookie over plain http, for one, so `APP` has to be served over https
 * for anybody to be signed in.
 */
const isWebkit = process.env.BROWSER === "webkit";

/** It says it is a Mac, and its keyboard is this machine's: the editor would wait for Command, and a text box for Control. */
const launchWebkit = async (options) => {
  const browser = await webkit.launch(options);
  const userAgent = `Mozilla/5.0 (X11; Linux) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${browser.version()} Safari/605.1.15`;
  const newContext = browser.newContext.bind(browser);
  browser.newContext = (context) => newContext({ userAgent, ...context });
  return browser;
};

/**
 * TWO WAYS OF SAYING "DO NOT CHECK THE CERTIFICATE", because they cover
 * different traffic and this app needs both.
 *
 * Every byte leaving this container is TLS-intercepted by the devcontainer
 * proxy, whose CA Chromium has never heard of. Pyodide is fetched from
 * `cdn.jsdelivr.net` at kernel start -- `pyodide.asm.wasm`, `python_stdlib.zip`
 * -- so without this, running any code fails with a bare "Failed to fetch"
 * that reads exactly like an application bug and sends you looking in the
 * wrong place.
 *
 * The launch flag covers the browser process; `ignoreHTTPSErrors` on the
 * context covers requests Playwright routes itself. Without such a proxy
 * both are unnecessary and harmless.
 *
 * `args` are more Chromium flags, such as a fake camera (`call.mjs`).
 *
 * `LIGHT=1` for a machine that is short of memory: a page of the dev server's
 * takes some 550 MB and not 970 (see {@link lighter}), and its code is never optimized.
 */
export const launch = async ({ args = [] } = {}) => {
  const slowMo = Number(process.env.SLOW ?? 0);
  if (isWebkit) return keepingVideos(await launchWebkit({ slowMo }));
  /**
   * The first that STARTS, not the first that exists: a full build whose
   * system libraries are missing (`libcairo.so.2`, say) fails at launch, and
   * the headless shell beside it is the same engine with fewer of them.
   */
  let failure;
  for (const executablePath of chromePaths()) {
    try {
      return keepingVideos(
        lighter(
          await chromium.launch({
            executablePath,
            args: ["--no-sandbox", "--disable-dev-shm-usage", "--ignore-certificate-errors", ...(process.env.LIGHT ? ["--js-flags=--optimize-for-size --no-opt --no-maglev --no-sparkplug", "--in-process-gpu"] : []), ...args],
            slowMo,
          }),
        ),
      );
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
};

/**
 * With `LIGHT` set, the app's modules come without the source maps that the dev
 * server writes into each, which V8 keeps with the code. The code is the same.
 *
 * Each is asked for once and kept for the other pages: with three pages loading at
 * once this process grew to 740 MB and the dev server by 350. Playwright holds what
 * `route.fetch` got until it is disposed of.
 */
const lighter = (browser) => {
  if (!process.env.LIGHT) return browser;
  const modules = new Map();
  const read = async (route) => {
    const answer = await route.fetch();
    try {
      const headers = answer.headers();
      const isCode = /javascript/.test(headers["content-type"] ?? "");
      const body = isCode ? (await answer.text()).replace(/\n\/\/# sourceMappingURL=data:[^\n]*/g, "") : await answer.body();
      return { status: answer.status(), headers, body };
    } finally {
      await answer.dispose();
    }
  };
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...options) => {
    const context = await newContext(...options);
    await context.route(/^https?:\/\/localhost:\d+\/(src|node_modules|@fs|\.svelte-kit)\//, async (route) => {
      const url = route.request().url();
      if (!modules.has(url)) modules.set(url, read(route));
      const answer = await modules.get(url).catch(() => undefined);
      if (answer?.status !== 200) modules.delete(url);
      await (answer === undefined ? route.abort() : route.fulfill(answer)).catch(() => undefined);
    });
    return context;
  };
  return browser;
};

/**
 * With `VIDEO` set, `browser.close()` closes each context first. Playwright
 * finishes a page's video when its context closes, and closing the browser
 * alone doesn't wait for that: a script that ended there left empty or cut-off
 * files.
 */
export const keepingVideos = (browser) => {
  if (!process.env.VIDEO) return browser;
  const close = browser.close.bind(browser);
  browser.close = async (...options) => {
    await Promise.all(browser.contexts().map((context) => context.close().catch(() => {})));
    return close(...options);
  };
  return browser;
};

export const newContext = async (browser) => {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1000 }, ignoreHTTPSErrors: true, ...recording() });
  // `RECORD=1`: every room logs its document's updates (development builds only; see `workspace/room-record.ts`).
  if (process.env.RECORD) await context.addInitScript(() => (window.__record = true));
  return context;
};

/**
 * Enroll `email` in the seeded course, so `enter` finds a workspace rather than
 * "Forbidden". Harmless when already enrolled. See `enroll.sh`, which this
 * finds beside itself, whatever folder the script runs from.
 */
export const enroll = (email) =>
  execFileSync(new URL("./enroll.sh", import.meta.url).pathname, [email], { stdio: "ignore" });

/**
 * Become `email` and land in the workspace for `activity`, in one navigation.
 *
 * NOT THE LOGIN FORM. `/dev/session` exists for exactly this (see
 * `backend/routes/dev.py`): it creates the user if new, sets the same cookie
 * the real login sets, and 303s to wherever you asked for. One GET replaces a
 * form fill, a checkbox and a redirect -- and it is the only one of those that
 * cannot break when the login page is restyled.
 *
 * The user must be ENROLLED in the course or the workspace renders the word
 * "Forbidden" and nothing else: `enroll` first.
 */
export const enter = async (context, { email, activity, app = APP }) => {
  const page = await context.newPage();
  const route = encodeURIComponent(`/app/?activity=${activity}`);
  await page.goto(`${app}/backend/dev/session?email=${encodeURIComponent(email)}&route=${route}`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  // The tree is the first thing that proves the workspace actually authorized;
  // waiting on it beats a fixed sleep, which is either too short or too slow.
  await page.waitForFunction(
    () => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    // The options are the THIRD argument; the second is what the function is given.
    undefined,
    { timeout: 120_000 },
  );
  return page;
};

/**
 * The files in the explorer.
 *
 * READ OFF `aria-label`, never off the text. The tree renders a name as its
 * stem, an ellipsis and its extension, each duplicated for measurement, so
 * `demo.py` is on screen as the text "demo.demo.……pypy" -- `getByText("demo.py")`
 * matches nothing, for a file you are looking straight at.
 */
export const files = (page) =>
  page.evaluate(() =>
    [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])]
      .map((el) => el.getAttribute("aria-label")),
  );

/** Open a file from the explorer and wait for its editor to mount. */
export const openFile = async (page, name) => {
  await page.getByRole("treeitem", { name, exact: true }).click({ timeout: 30_000 });
  await page.waitForSelector(".monaco-editor", { timeout: 40_000 });
  await page.waitForTimeout(2_000);
};

/**
 * What the editor is showing.
 *
 * Monaco renders a space as a NON-BREAKING space, so text plainly on screen
 * fails `includes()` against the string that was typed. It also mounts more
 * than once per page -- the file, the chat attachment, the whiteboard -- so
 * read every `.view-lines` and join, rather than trusting `.first()`.
 */
/**
 * IN THE ORDER THEY ARE DRAWN, not the order they are in the page. Monaco
 * keeps a line's element and moves it, by its `top`, rather than moving the
 * element -- after enough edits the page order is not the line order, and
 * reading `innerText` straight off reports a file whose lines are shuffled.
 *
 * And a line's `textContent`, not its `innerText`: another person's caret is
 * drawn inside the line as an absolutely positioned span, which `innerText`
 * counts as a block and reports as a line break where their caret is.
 */
export const editorText = async (page) =>
  (
    await page
      .locator(".view-lines")
      .evaluateAll((all) =>
        all.map((lines) =>
          [...lines.querySelectorAll(":scope > .view-line")]
            .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
            .map((line) => line.textContent)
            .join("\n"),
        ),
      )
      .catch((reason) => {
        // A tab the machine had no memory left for is not a file that says nothing.
        if (/crashed/i.test(String(reason))) throw reason;
        return [];
      })
  )
    .join("\n")
    .replace(/\u00a0/g, " ");

/**
 * Put exactly `code` into the focused editor, indentation and all.
 *
 * THIS IS THREE ATTEMPTS DEEP, and the first two are the ones you would write.
 *
 * `keyboard.type` sends real key events and Monaco answers them as it would a
 * person: after `for i in range(4):` it volunteers its own indent, which lands
 * on top of the indent already in your string, and around a dedent it can eat
 * the newline outright -- four lines of ordinary Python arriving as
 * `iprint(...)` and a `NameError` about a program you did not write.
 *
 * `keyboard.insertText` fixes the mangling but not the indenting: it pastes in
 * one event, and Monaco still re-indents what it considers a continuation. A
 * `print(...)` written flush left after a `for` block silently becomes the last
 * statement INSIDE the loop -- the code runs, prints four times instead of
 * once, and nothing anywhere reports that what ran was not what you sent.
 *
 * So: one line at a time, deleting the indent Monaco offers before writing the
 * line's own. `Shift+Home` twice because the first press is "smart" and stops
 * at the first non-space character; the second takes the rest.
 */
export const write = async (page, code, { clear = true } = {}) => {
  if (clear) {
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Delete");
  } else {
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
  }
  const lines = code.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (i) {
      await page.keyboard.press("Enter");
      await page.keyboard.press("Shift+Home");
      await page.keyboard.press("Shift+Home");
      await page.keyboard.press("Delete");
    }
    await page.keyboard.insertText(lines[i]);
  }
};

/**
 * Put `code` in the open file, run it, and return what THAT run printed.
 *
 * REPLACES THE FILE BY DEFAULT, and that is the important word. A workspace is
 * persistent -- it is the same file on the server next time you sign in -- so
 * appending, which is the obvious thing, means every run of your harness
 * leaves the last one behind and the fifth run is executing five copies of
 * your code. Pass `{ append: true }` if that is genuinely what you want.
 *
 * READS ONLY ITS OWN SLICE of the output. `[data-region="outputs"]` holds every
 * run of the file since the workspace was made, as an `execution` header
 * followed by that run's lines as SIBLINGS -- not children. So the output is
 * the elements between this run's header and the next one, and anything
 * simpler reports the previous run's text as this run's.
 *
 * WAITS ON `data-ok`, WHICH IS THE ACTUAL SIGNAL. The header carries
 * `data-ok="running"` while the kernel is working and flips to `"true"` (or
 * `"false"`) when it is done. Two lesser signals look tempting and are both
 * wrong: the element itself appears the instant Run is clicked, so waiting for
 * it returns an empty string; and waiting for the OUTPUT to stop growing hangs
 * for the whole timeout on a program that correctly prints nothing -- which,
 * since a run no longer echoes its last expression, is an ordinary thing for a
 * program to do.
 *
 * The timeout is in minutes because the first run of a session downloads the
 * pyodide runtime from the CDN before it can execute a line.
 */
export const runCode = async (page, code, { timeout = 180_000, append = false } = {}) => {
  const before = await page.locator('[data-region="execution"]').count();
  await page.locator(".monaco-editor").first().click();
  await write(page, code, { clear: !append });
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "Run", exact: true }).click();

  const sliceOf = (n) =>
    page.evaluate((index) => {
      const region = document.querySelector('[data-region="outputs"]');
      if (!region) return null;
      const kids = [...region.children];
      const headers = kids.filter((k) => k.getAttribute("data-region") === "execution");
      if (!headers[index]) return null;
      const from = kids.indexOf(headers[index]);
      const to = headers[index + 1] ? kids.indexOf(headers[index + 1]) : kids.length;
      return kids.slice(from + 1, to).map((k) => k.innerText).join("\n");
    }, n);

  await page
    .locator(`[data-region="execution"]:not([data-ok="running"])`)
    .nth(before)
    .waitFor({ state: "attached", timeout });
  await page.waitForTimeout(400); // the last stdout line paints just after the flag flips
  const last = await sliceOf(before);
  return (last ?? "").replace(/\u00a0/g, " ").trim();
};

/**
 * Ask the tutor and return what it says back.
 *
 * `section[data-region="assistant"]` because TWO elements carry that region --
 * a wrapping div and the panel itself -- and an unqualified locator is a
 * strict-mode violation rather than a useful error.
 */
export const ask = async (page, question, { timeout = 180_000 } = {}) => {
  const panel = page.locator('section[data-region="assistant"]');
  const box = panel.locator("textarea, [contenteditable='true'], input[type='text']").first();
  await box.click();
  await box.fill(question).catch(async () => {
    await page.keyboard.type(question, { delay: 8 });
  });
  const before = (await panel.innerText()).length;
  const submit = panel.getByRole("button", { name: "Submit" });
  await submit.click();

  // DONE IS THE BUTTON SAYING "Submit" AGAIN. It says "Stop" from the moment
  // a question is sent until its answer is finished, tool rounds and all.
  // Text alone is not enough: a model may write a sentence, then go quiet
  // while it reads files, and reading at the first pause returns half an
  // answer -- and the next question, typed over it, is refused. Growth then
  // stillness is kept as well, for an answer that is drawn a moment after
  // its stream ends.
  const deadline = Date.now() + timeout;
  let last = -1;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1_500);
    const text = await panel.innerText();
    const ready = await submit.isVisible().catch(() => false);
    if (ready && text.length > before + question.length + 20 && text.length === last) break;
    last = text.length;
  }
  const after = await panel.innerText();
  const at = after.lastIndexOf(question);
  return (at === -1 ? after : after.slice(at + question.length)).trim();
};
