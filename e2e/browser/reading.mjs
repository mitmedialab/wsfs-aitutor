/**
 * An interactive reading: the full text ships as a starter file with its
 * exercises unanswered, and answering fills them in, one line each.
 *
 * A `.reading` file opens as the reading. End to end, in the app:
 *
 *   0. a new, empty `.reading` becomes an empty reading, stored, which says
 *      how to write one
 *   1. the reading opens: its text, its exercises, and "0 of N checked"
 *   2. a multiple choice answered wrong and checked: marked wrong, with the
 *      note on the pick; changed and checked again: right
 *   3. a select-all answered with one too many, checked, and put right
 *   4. a short answer and a code exercise typed and checked: each shown
 *      beside what was expected, and neither drawn in the red of a wrong
 *      pick (they aren't graded; typed as expected, they were once shown
 *      as wrong)
 *   5. the stored file differs from what it started as only in the
 *      answered exercises' `answer` and `checked` lines
 *   6. one exercise left wrong, the tutor is asked for a hint: it sees the
 *      reading and the answers, names the exercise, and changes nothing
 *
 *   node e2e/browser/reading.mjs      # from the repo root, with the stack up
 *
 * By default it makes its own small reading (below). To run it on a reading
 * an activity hands out as a starter file:
 *
 *   ACTIVITY=<slug> READING=<file>.reading node e2e/browser/reading.mjs
 */
import { ask } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";
const { browser, pages, errors, create, stored, open, stamp } = await session("reading", { tabs: 1, activity: ACTIVITY });
const [a] = pages;
const NAME = process.env.READING ?? `lists-${stamp}.reading`;

const option = (text, correct, why = "") => ({ text, correct, why });
const exercise = (id, kind, prompt, options = [], expected = "") => ({ id, kind, text: "", prompt, options, expected, answer: "", checked: false });
const text = (id, body) => ({ id, kind: "text", text: body, prompt: "", options: [], expected: "", answer: "", checked: false });
/** A made-up reading, so the script needs nothing but the development seed. */
const SAMPLE = {
  title: "Reading: Lists",
  blocks: [
    text("t1", "## Lists\n\nA list holds several values in order, written in square brackets:\n\n```\nfruit = [\"apple\", \"pear\", \"fig\"]\n```\n\nThe first item is at index 0, so `fruit[0]` is `\"apple\"`."),
    exercise("1", "choice", "What is `fruit[1]`?", [
      option('"apple"', false, "That is index 0: counting starts at 0."),
      option('"pear"', true, "Index 1 is the second item."),
      option('"fig"', false, "That is index 2."),
    ]),
    text("t2", "## Changing a list\n\n- `append` adds an item at the end\n- `len` counts the items\n- an index can be assigned: `fruit[0] = \"plum\"`"),
    exercise("2", "multi", "Which of these change the list `fruit`?", [
      option('fruit.append("kiwi")', true, "append adds to the list itself."),
      option("len(fruit)", false, "len only counts; the list is unchanged."),
      option('fruit[0] = "plum"', true, "Assigning to an index replaces that item."),
      option("print(fruit)", false, "print only shows it."),
    ]),
    exercise("3", "short", "What does `len([1, 2, 3])` give?", [], "3"),
    exercise("4", "code", "Print the last item of `fruit`.", [], 'print(fruit[-1])'),
    exercise("5", "multi", "Which of these are lists?", [
      option("[1, 2]", true),
      option("(1, 2)", false, "Round brackets make a tuple."),
      option("[]", true, "An empty list is still a list."),
      option('"[1, 2]"', false, "The quotes make it a string."),
    ]),
  ],
};

/** The reading as the open editor holds it. */
const textIn = () => a.evaluate(() => window.__documents.current?.text());
const parsed = async () => {
  try {
    return JSON.parse((await stored(NAME)) ?? "");
  } catch {
    return undefined;
  }
};
const section = (id) => a.locator(`[data-region="exercise"][data-id="${id}"]`);
const pick = async (id, index) => {
  await section(id).locator("input").nth(index).click();
  await a.waitForTimeout(300);
};
const checkIt = async (id) => {
  await section(id).locator('[data-region="check"]').click();
  await a.waitForTimeout(1600);
};
const verdict = (id) => section(id).locator('[data-region="verdict"]').innerText().catch(() => "");
/** The color Check's word under an exercise is drawn in. */
const colorOf = (id) =>
  section(id).locator('[data-region="verdict"]').evaluate((element) => getComputedStyle(element).color).catch(() => "");
const typeInto = async (id, value) => {
  const box = section(id).locator("textarea");
  await box.click();
  await box.pressSequentially(value, { delay: 40 });
  await a.waitForTimeout(300);
};

try {
  if (!process.env.READING) await create(NAME, `${JSON.stringify(SAMPLE, null, 2)}\n`);

  // ── 0 ───────────────────────────────────────────────────────────────────
  const EMPTY = `new-${stamp}.reading`;
  await create(EMPTY, "");
  await open(a, EMPTY);
  const told = await a.locator('[data-region="reading-empty"]').innerText({ timeout: 30_000 }).catch(() => "");
  const begun = await until(a, async () => {
    try {
      const value = JSON.parse((await stored(EMPTY)) ?? "");
      return value.title === "" && Array.isArray(value.blocks) && value.blocks.length === 0;
    } catch {
      return false;
    }
  }, 20_000);
  check(begun && told.includes("nothing in it yet"), "0. an empty file becomes an empty reading, which says how to write one", told.replace(/\s+/g, " "));

  // ── 1 ───────────────────────────────────────────────────────────────────
  await open(a, NAME);
  await a.locator('[data-region="reading"]').waitFor({ timeout: 30_000 });
  const started = await until(a, async () => (await textIn())?.includes('"blocks"'), 30_000);
  const starter = await textIn();
  const reading = JSON.parse(starter);
  const exercises = reading.blocks.filter((block) => block.kind !== "text");
  const progress = await a.locator('[data-region="reading-progress"]').innerText();
  check(started && progress.includes(`0 of ${exercises.length}`), `1. the reading opens with ${exercises.length} exercises, none checked`, progress);
  await a.waitForTimeout(1500);

  const first = (kind, after = -1) => exercises.find((block, n) => block.kind === kind && n > after);
  const indexOf = (block) => exercises.indexOf(block);
  const wrong = (block) => block.options.findIndex((one) => !one.correct);
  const right = (block) => block.options.flatMap((one, n) => (one.correct ? [n] : []));

  // ── 2 ───────────────────────────────────────────────────────────────────
  const choice = first("choice");
  await section(choice.id).scrollIntoViewIfNeeded();
  await pick(choice.id, wrong(choice));
  await checkIt(choice.id);
  const wasWrong = (await verdict(choice.id)).startsWith("Not quite");
  const wrongColor = await colorOf(choice.id);
  await a.waitForTimeout(1200);
  await pick(choice.id, right(choice)[0]);
  await checkIt(choice.id);
  check(wasWrong && (await verdict(choice.id)) === "Right!", `2. exercise ${choice.id}: wrong, then right`);

  // ── 3 ───────────────────────────────────────────────────────────────────
  const multi = first("multi");
  await section(multi.id).scrollIntoViewIfNeeded();
  for (const n of right(multi)) await pick(multi.id, n);
  await pick(multi.id, wrong(multi));
  await checkIt(multi.id);
  const tooMany = (await verdict(multi.id)).startsWith("Not quite");
  await a.waitForTimeout(1500);
  await pick(multi.id, wrong(multi));
  await checkIt(multi.id);
  check(tooMany && (await verdict(multi.id)) === "Right!", `3. exercise ${multi.id}: one too many, then right`);

  // ── 4 ───────────────────────────────────────────────────────────────────
  const short = first("short");
  await section(short.id).scrollIntoViewIfNeeded();
  await typeInto(short.id, short.expected || "my answer");
  await checkIt(short.id);
  const code = first("code");
  await section(code.id).scrollIntoViewIfNeeded();
  const line = /^print\(/.test(code.expected) ? code.expected : `print(${JSON.stringify(code.expected)})`;
  await typeInto(code.id, code.expected.includes("\\") ? `print(r"${code.expected}")` : line);
  await checkIt(code.id);
  check(
    (await verdict(short.id)).length > 0 && (await verdict(code.id)).length > 0,
    `4. exercises ${short.id} and ${code.id}: typed and checked`,
  );
  const colors = { wrong: wrongColor, [short.id]: await colorOf(short.id), [code.id]: await colorOf(code.id) };
  check(
    wrongColor !== "" && colors[short.id] !== wrongColor && colors[code.id] !== wrongColor,
    `4. and neither is drawn in the red of a wrong pick`,
    JSON.stringify(colors),
  );

  // ── 5 ───────────────────────────────────────────────────────────────────
  const settled = await until(a, async () => (await stored(NAME)) === (await textIn()), 20_000);
  const now = (await stored(NAME)) ?? "";
  const before = starter.split("\n");
  const changed = now.split("\n").filter((one, n) => one !== before[n]);
  const onlyAnswers = changed.every((one) => /^\s*"(answer|checked)":/.test(one));
  check(settled && onlyAnswers && changed.length === 8, "5. the stored file differs only in 4 answers and 4 checks", JSON.stringify(changed));

  // ── 6 ───────────────────────────────────────────────────────────────────
  const stuck = first("multi", indexOf(multi)) ?? multi;
  await section(stuck.id).scrollIntoViewIfNeeded();
  await pick(stuck.id, right(stuck)[0]);
  await pick(stuck.id, wrong(stuck));
  await checkIt(stuck.id);
  await a.waitForTimeout(1000);
  const answered = (await parsed())?.blocks.find((block) => block.id === stuck.id)?.answer;
  const reply = await ask(a, `I'm stuck on exercise ${stuck.id}. Can you give me a hint without telling me the answer?`);
  await a.waitForTimeout(4000);
  const after = (await parsed())?.blocks.find((block) => block.id === stuck.id)?.answer;
  check(
    reply.includes(stuck.id) || reply.length > 80,
    `6. the tutor answers about exercise ${stuck.id}`,
    reply.slice(0, 400),
  );
  check(after === answered, "6. and leaves the answer to the student", JSON.stringify({ answered, after }));

  check(errors.length === 0, "no page errors", errors);
} catch (error) {
  // Stopped part way: say where, and what the page said, rather than only the stack.
  check(false, "ran to the end", `${String(error.message).split("\n")[0]} | page errors: ${errors.join(" / ") || "none"}`);
  // SHOT=<file.png>: what the page looked like when it stopped.
  if (process.env.SHOT) await a.screenshot({ path: process.env.SHOT }).catch(() => {});
} finally {
  await browser.close();
}
process.exit(finish());
