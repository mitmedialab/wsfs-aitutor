/**
 * Two people in one code file see each other's caret and selection, in the
 * other's color, with the name they gave.
 *
 * Two tabs of one user, which are two Yjs clients in the file's room, as two
 * people are. Tab A gives a name ("Ada", as the call remembers one); tab B
 * gives none. Under y-sweet or liveblocks it checks:
 *
 *   1. B's editor shows A's caret at once, before A has done anything, and
 *      A's shows B's, with no name since B gave none
 *   2. A selects "hello" on line 1: B's editor shades it, puts A's caret at
 *      its end, and names it "Ada", the name and the caret in one color
 *   3. A moves to line 2: B's editor moves A's caret there
 *   4. B adds a line at the top: A's caret moves down with the text it is by
 *   5. A's tab closes: B's editor draws A no more
 *
 * Under `none` there is no awareness, so nobody is drawn: it checks that
 * instead, and that typing still reaches the other tab.
 *
 *   node e2e/browser/code-cursors.mjs      # from the repo root, with the stack up
 */
import { editorText } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const NAME = `cursors-${Date.now().toString(36)}.py`;
const REMEMBERED = "wsfs-call-name";

const { browser, context, pages, errors, create, open } = await session("code-cursors", { tabs: 2 });
const [a, b] = pages;

/** What a tab's code editor draws of other people. */
const drawn = (page) =>
  page.evaluate(() => {
    const top = (element) => element.getBoundingClientRect().top;
    const lines = [...document.querySelectorAll(".monaco-editor .view-lines > .view-line")].sort((x, y) => top(x) - top(y));
    const lineOf = (element) => {
      const at = top(element);
      return lines.findIndex((line) => Math.abs(top(line) - at) < 4) + 1;
    };
    const carets = [...document.querySelectorAll(".monaco-editor .remote-caret")];
    const names = [...document.querySelectorAll(".monaco-editor .remote-name")];
    return {
      carets: carets.map((caret) => ({ line: lineOf(caret), color: getComputedStyle(caret).borderLeftColor })),
      selections: document.querySelectorAll(".monaco-editor .remote-selection").length,
      names: names.map((name) => ({ text: name.textContent, color: getComputedStyle(name).backgroundColor })),
    };
  });

try {
  let service;
  context.on("response", async (response) => {
    if (!/\/collaboration\/token$/.test(new URL(response.url()).pathname) || new URL(response.url()).searchParams.has("room")) return;
    service ??= (await response.json().catch(() => ({}))).provider;
  });
  // A gave a name, B none: read as each page loads (`lib/call/name.svelte.ts`).
  await a.addInitScript((key) => localStorage.setItem(key, "Ada"), REMEMBERED);
  await b.addInitScript((key) => localStorage.removeItem(key), REMEMBERED);
  for (const page of [a, b]) {
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
    await page.waitForFunction(() => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0, undefined, { timeout: 120_000 });
  }
  console.log(`collaboration service: ${service ?? "unknown"}`);

  check((await create(NAME, "print('hello')\nprint('bye')\n")) === 200, `made ${NAME}`);
  for (const page of [a, b]) {
    await open(page, NAME);
    await until(page, async () => (await editorText(page)).includes("print('bye')"), 40_000);
  }

  if (service === "none") {
    await a.waitForTimeout(3000);
    const none = [await drawn(a), await drawn(b)];
    check(none.every(({ carets, names }) => carets.length === 0 && names.length === 0), "under none, nobody's caret is drawn: there is no awareness", JSON.stringify(none));
    await a.locator(".monaco-editor").first().click();
    await a.keyboard.press("Control+End");
    await a.keyboard.insertText("# from A");
    check(await until(b, async () => (await editorText(b)).includes("# from A"), 15_000), "and typing still reaches the other tab");
  } else {
    check(
      await until(b, async () => (await drawn(b)).carets.length === 1, 20_000),
      "B's editor shows A's caret as soon as both have the file open",
      JSON.stringify(await drawn(b)),
    );
    check(
      await until(a, async () => {
        const seen = await drawn(a);
        return seen.carets.length === 1 && seen.names.length === 0;
      }, 20_000),
      "and A's shows B's, with no name: B gave none",
      JSON.stringify(await drawn(a)),
    );

    // A selects "hello", as a person does.
    await a.locator(".monaco-editor .view-lines").first().click();
    await a.keyboard.press("Control+Home");
    for (let i = 0; i < 7; i++) await a.keyboard.press("ArrowRight");
    for (let i = 0; i < 5; i++) await a.keyboard.press("Shift+ArrowRight");
    const selected = await until(b, async () => {
      const seen = await drawn(b);
      return seen.selections === 1 && seen.names.length === 1 && seen.carets[0]?.line === 1;
    }, 15_000);
    const seen = await drawn(b);
    check(selected, "A selects \"hello\": B's editor shades it and puts A's caret at its end, on line 1", JSON.stringify(seen));
    check(seen.names[0]?.text === "Ada", "and names it Ada", JSON.stringify(seen.names));
    check(
      seen.names.length === 1 && seen.carets.length === 1 && seen.names[0].color === seen.carets[0].color,
      "in one color, the caret and the name",
      `${seen.carets[0]?.color} / ${seen.names[0]?.color}`,
    );

    await a.keyboard.press("ArrowDown");
    check(
      await until(b, async () => {
        const now = await drawn(b);
        return now.carets[0]?.line === 2 && now.selections === 0;
      }, 15_000),
      "A moves to line 2: B's editor moves A's caret there, with nothing selected",
      JSON.stringify(await drawn(b)),
    );

    // B adds a line at the top, typing as a person does.
    await b.locator(".monaco-editor .view-lines").first().click();
    await b.keyboard.press("Control+Home");
    await b.keyboard.insertText("# a note\n");
    check(
      await until(b, async () => (await drawn(b)).carets[0]?.line === 3, 15_000),
      "B adds a line at the top: A's caret moves down with the text it is by",
      JSON.stringify(await drawn(b)),
    );

    // Whatever A had in flight is cut off with it, and is no error of the app's.
    const beforeClosing = errors.length;
    const closed = Date.now();
    await a.close();
    const gone = await until(b, async () => (await drawn(b)).carets.length === 0, 45_000);
    check(gone, "A's tab closes: B's editor draws A no more", `after ${((Date.now() - closed) / 1000).toFixed(1)}s`);
    errors.splice(beforeClosing, Infinity, ...errors.slice(beforeClosing).filter((error) => !error.startsWith("A:")));
  }
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
