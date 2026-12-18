/**
 * The tutor and the student's code, for real: a real model, the real chat,
 * the student's own editor. The tutor reads the workspace through its server
 * tools (`list_files`, `read_file`, `search_files`, `read_run_output`) and
 * changes nothing itself: an edit is a card the student applies or dismisses,
 * unless they have switched on letting it change their files without asking.
 *
 *   1. main.py calls a helper in another file that divides by zero on an
 *      empty list, and has been run, so the crash is in the run output.
 *      Asked "why does my program crash?", the tutor says why and changes
 *      nothing. (It may answer from the run's traceback alone, which shows
 *      the helper's failing line; Gemini reads the helper anyway, GPT and
 *      Kimi often don't.) Or, when the course carries the errors skill
 *      `filesystems.mjs` writes ("ask what they expected first"), it asks
 *      what they expected of the empty list, as the course told it to.
 *   2. asked "can you fix it?" (once the student has said what they
 *      expected, when it asked), it offers a change as a card -- and nothing
 *      in the workspace changes until the student clicks. (It may write the
 *      change from the traceback too: the edit tool checks its text is in
 *      the file, and the traceback shows the line.)
 *   3. Apply changes the file; one Ctrl-Z in the editor takes it back. After
 *      a reload every card is drawn as it was left: the applied one applied,
 *      with no Apply or Dismiss
 *   4. asked what a third file defines -- one nothing opens, imports or
 *      attaches -- it names the function there, and the answers show the
 *      server read (`read_file` or `search_files`) it came from, in this
 *      answer or an earlier one (whose result its history carries)
 *   5. with "let the tutor change my files without asking" switched on in
 *      the chat's heading, a change is made with no click, and its card says
 *      it was made without asking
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
/** A file nothing opens, imports or attaches: only a read can say what is in it. */
const UNOPENED = `stats_${stamp}.py`;
const HIDDEN = `spread_${stamp}`;
const program = `from ${HELPER} import average\n\nmarks = []\nprint("Class average:", average(marks))`;

/** The tool calls the answers show, by tool name, in order. */
const toolsShown = () =>
  a.locator('[data-region="tool-read"], [data-region="tool-lines"], [data-region="tool-proposal"]').evaluateAll((all) =>
    all.map((one) => one.getAttribute("data-tool") ?? one.getAttribute("data-region")),
  );

try {
  await create(LIB, helper);
  await create(UNOPENED, `def ${HIDDEN}(marks):\n    return max(marks) - min(marks)\n`);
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
  console.log("\nasked why it crashes, the tutor says why");
  const told = await ask(a, "Why does my program crash?");
  const read = a.locator('[data-region="tool-read"][data-tool="read_file"], [data-region="tool-read"][data-tool="search_files"]');
  const explains = /zero|empty|len\(/i.test(told);
  const asksFirst = /expect/i.test(told) && /average|marks|empty|no numbers|nothing in/i.test(told);
  check(
    explains || asksFirst,
    "it says what is wrong (the list is empty, so it divides by zero), or asks what they expected of it, as the course's errors skill says",
    told.slice(0, 300),
  );
  check(
    (await stored(MAIN)) === before[MAIN] && (await stored(LIB)) === before[LIB],
    "and changes nothing",
  );

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nasked to fix it, the tutor offers a change as a card");
  // A tutor that asked what they expected waits for the answer, as a teacher would.
  // BY THE QUESTION, not by a missing explanation: the question itself names the
  // empty list ("what did you expect when marks is empty?"), which reads as one.
  if (asksFirst || !explains) await ask(a, "I expected it to say there are no marks yet, not crash.");
  const fixing = await ask(a, "Can you fix it?");
  const card = a.locator('[data-region="tool-proposal"][data-state="offered"]').first();
  const offered = await until(a, async () => (await card.count()) > 0, 120_000);
  check(offered, "a card offers a change, with Apply and Dismiss", `${JSON.stringify(await toolsShown())} ${fixing.slice(0, 300)}`);
  if (!offered) throw new Error("no card to apply: the steps after this one need it");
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
  console.log("\nApply changes the file; one Ctrl-Z takes it back; a reload shows it applied");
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
  // What was pressed is kept with the transcript, not only in the page.
  const proposals = a.locator('[data-region="tool-proposal"]');
  const states = () => proposals.evaluateAll((all) => all.map((one) => one.getAttribute("data-state")));
  const left = JSON.stringify(await states());
  await a.reload({ waitUntil: "domcontentloaded" });
  check(
    await until(a, async () => JSON.stringify(await states()) === left, 60_000),
    "after a reload every card is drawn as it was left, the applied one applied",
    `${left} then ${JSON.stringify(await states())}`,
  );
  check(
    (await applied.first().locator('[data-region="proposal-apply"], [data-region="proposal-dismiss"]').count()) === 0,
    "and it offers no Apply or Dismiss",
  );

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\nasked about a file nothing shows, the tutor reads it");
  // Not the helper: Apply and Ctrl-Z opened it, and an open file goes with
  // every question. In this answer or an earlier one: a model that read the
  // workspace earlier may answer from what that read returned.
  const listed = await ask(a, `What functions are defined in ${UNOPENED}?`);
  check(listed.includes(HIDDEN), "it names the function only the file shows", listed.slice(0, 300));
  check((await read.count()) >= 1, "and the answers show the read_file or search_files call it came from", JSON.stringify(await toolsShown()));

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nwith the switch on, the tutor changes the file without asking");
  await a.locator('[data-region="changes-without-asking"]').first().click();
  await ask(a, `Please add the comment "# checked by the tutor" as the first line of ${MAIN}.`);
  check(
    await until(a, async () => ((await stored(MAIN)) ?? "").includes("# checked by the tutor"), 60_000),
    "the file changed with no click",
    (await stored(MAIN))?.slice(0, 200),
  );
  check(
    (await a.locator('[data-region="proposal-status"]').allInnerTexts()).some((one) => /without asking/.test(one)),
    "and its card says it was made without asking",
    await a.locator('[data-region="proposal-status"]').allInnerTexts().then((all) => all.join(" | ")),
  );
  await a.locator('[data-region="changes-without-asking"]').first().click();

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
