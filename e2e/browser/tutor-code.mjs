/**
 * The tutor and the student's code, for real: a real model, the real chat,
 * the student's own editor. The tutor reads the workspace through its server
 * tools (`list_files`, `read_file`, `search_files`, `read_run_output`) and
 * changes nothing itself: an edit is a card the student applies or dismisses.
 *
 *   1. main.py calls a helper in another file that divides by zero on an
 *      empty list, and has been run, so the crash is in the run output.
 *      Asked "why does my program crash?", the tutor reads the files (the
 *      helper is not attached to the question, so it has to)
 *   2. asked "can you fix it?", it offers a change as a card -- and nothing
 *      in the workspace changes until the student clicks
 *   3. Apply changes the file; one Ctrl-Z in the editor takes it back
 *
 * Needs the stack up and a real model key in the backend. Answers vary, so
 * the checks are on the tool calls the answer shows and on what the files
 * hold, not on wording.
 *
 *   node e2e/browser/tutor-code.mjs
 */
import { ask, runCode } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("tutorcode", { tabs: 1 });
const [a] = pages;

const MAIN = "main.py";
/** A module name: letters, digits and underscores only. */
const HELPER = `grades_${stamp}`;
const LIB = `${HELPER}.py`;
const helper = "def average(marks):\n    total = sum(marks)\n    return total / len(marks)\n";
const program = `from ${HELPER} import average\n\nmarks = []\nprint("Class average:", average(marks))`;

/** The tool calls the answers show, by tool name, in order. */
const toolsShown = () =>
  a.locator('[data-region="tool-read"], [data-region="tool-lines"], [data-region="tool-proposal"]').evaluateAll((all) =>
    all.map((one) => one.getAttribute("data-tool") ?? one.getAttribute("data-region")),
  );

try {
  await create(LIB, helper);
  await open(a, MAIN);
  await a.waitForSelector(".monaco-editor", { timeout: 40_000 });
  const printed = await runCode(a, program);
  check(/ZeroDivisionError/.test(printed), "main.py crashes when run", printed.slice(-200));
  check(
    await until(a, async () => ((await stored(MAIN)) ?? "").includes(`from ${HELPER} import average`), 20_000),
    "and the server has main.py as written",
  );
  const before = { [MAIN]: await stored(MAIN), [LIB]: await stored(LIB) };

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nthe tutor reads the files before it answers");
  const told = await ask(a, "Why does my program crash?");
  const read = a.locator('[data-region="tool-read"][data-tool="read_file"], [data-region="tool-read"][data-tool="search_files"]');
  check((await read.count()) >= 1, "the answer shows a read_file or search_files call", JSON.stringify(await toolsShown()));
  check(/zero|empty|len\(/i.test(told), "it says what is wrong: the list is empty, so it divides by zero", told.slice(0, 300));
  check(
    (await stored(MAIN)) === before[MAIN] && (await stored(LIB)) === before[LIB],
    "and changes nothing",
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nasked to fix it, the tutor offers a change as a card");
  await ask(a, "Can you fix it?");
  const card = a.locator('[data-region="tool-proposal"][data-state="offered"]').first();
  check(
    await until(a, async () => (await card.count()) > 0, 120_000),
    "a card offers a change, with Apply and Dismiss",
    JSON.stringify(await toolsShown()),
  );
  const path = (await card.getAttribute("data-path")) ?? "";
  const name = path.split("/").pop() ?? "";
  console.log(`  the card changes ${path}: ${(await card.locator('[data-region="proposal-diff"]').innerText()).trim()}`);
  check(name === MAIN || name === LIB, "to one of the student's files", path);
  await a.waitForTimeout(1500);
  check(
    (await stored(MAIN)) === before[MAIN] && (await stored(LIB)) === before[LIB],
    "and until the student clicks, nothing in the workspace has changed",
  );

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nApply changes the file; one Ctrl-Z takes it back");
  await card.locator('[data-region="proposal-apply"]').click();
  const applied = a.locator('[data-region="tool-proposal"][data-state="applied"]');
  check(
    await until(a, async () => (await applied.count()) > 0, 20_000),
    "the card says it is applied",
    await a.locator('[data-region="proposal-status"]').allInnerTexts().then((all) => all.join(" | ")),
  );
  check(
    await until(a, async () => (await stored(name)) !== before[name], 20_000),
    "the file the card named has changed on the server",
    await stored(name),
  );
  check((await stored(name === MAIN ? LIB : MAIN)) === before[name === MAIN ? LIB : MAIN], "and the other file has not");
  // Apply leaves the focus in that file's editor, so the key goes to it.
  await a.keyboard.press("Control+Z");
  check(
    await until(a, async () => (await stored(name)) === before[name], 20_000),
    "one Ctrl-Z puts the file back as it was",
    await stored(name),
  );

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
