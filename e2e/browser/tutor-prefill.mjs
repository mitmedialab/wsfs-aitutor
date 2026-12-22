/**
 * The prefill, in the real app: what went with each question before the
 * tutor saw it, as the answer's row in `wsfs_chat_prefills` and its reads in
 * `wsfs_chat_prefill_reads` keep it (`backend/llms/tutor/prefill.py`; "The
 * prefill" in TUTOR.md), and as the panel shows it under the question.
 *
 * With no decider (`TUTOR_PREFILL_MODEL=` empty, or no `OPENROUTER_API_KEY`),
 * the rule alone; with one (the default where that key is set), the rule and
 * the decider. The rule's reads are the same either way:
 *
 *   1. asked with no file open, the question goes with nothing: no file is
 *      on screen, and the rule made no reads
 *   2. asked with main.py open, the answer streams in, and main.py's text
 *      went with the question: the rule's read is `text main.py`. Under the
 *      question main.py is marked as sent as text, and opens to show the
 *      text the tutor was given
 *   3. asked with a file too large for the rule open (more than its 12,000
 *      characters), the file is on screen and the rule did not send its text
 *      (a decider may)
 *
 * Any model will do: the checks are on the rows, not on the words, so the
 * tour's stand-in model (`tour/stand-in-model`, no key) is enough. The rows
 * are read with `psql` in the stack's database container, read-only. Give
 * the same `DEV_ID=<id>` as the stack.
 *
 *   node e2e/browser/tutor-prefill.mjs
 */
import { execFileSync } from "node:child_process";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, open, email, stamp } = await session("prefill", { tabs: 1 });
const [a] = pages;

/** The stack's database container, by the rule the stack's own scripts use (`backend/cli/instance.sh`). */
const database = execFileSync("bash", ["-c", 'source "$1" && printf %s "$AI_TUTOR_DB_CONTAINER"', "-", new URL("../../backend/cli/instance.sh", import.meta.url).pathname], {
  encoding: "utf8",
});

/** One read that went, as `text main.py`, `picture left.board` or `run main.py`. */
const read = "CASE WHEN r.execution_id IS NOT NULL THEN 'run ' WHEN r.picture THEN 'picture ' ELSE 'text ' END || h.name";

/** Every prefill this user's answers kept, oldest first, read in a read-only transaction. */
const prefills = () => {
  const sql = `
    BEGIN READ ONLY;
    SELECT coalesce(json_agg(row_to_json(one) ORDER BY one.at), '[]') FROM (
      SELECT q.text AS question, p.outcome, p.decider, p.milliseconds, p.timestamp AS at,
             (SELECT coalesce(json_agg(${read}), '[]') FROM wsfs_chat_prefill_reads r JOIN wsfs_heads h ON h.entry_id = r.entry_id
               WHERE r.prefill_id = p.id AND r.sent AND r.rule) AS rule,
             (SELECT coalesce(json_agg(${read}), '[]') FROM wsfs_chat_prefill_reads r JOIN wsfs_heads h ON h.entry_id = r.entry_id
               WHERE r.prefill_id = p.id AND r.sent AND NOT r.rule) AS chosen,
             (SELECT json_agg(DISTINCT h.name) FROM wsfs_chat_attachments t JOIN wsfs_heads h ON h.entry_id = t.entry_id
               WHERE t.message_id = q.id AND t.editor IS NOT NULL) AS on_screen
      FROM wsfs_chat_prefills p
      JOIN wsfs_chat_answers r ON r.id = p.answer_id
      JOIN wsfs_chat_questions q ON q.id = r.message_id
      JOIN users u ON u.id = r.user_id
      WHERE u.email = :'email'
    ) one;
    COMMIT;`;
  const out = execFileSync("docker", ["exec", "-i", database, "psql", "-U", "postgres", "-d", "postgres", "-At", "-v", "ON_ERROR_STOP=1", "-v", `email=${email}`], {
    input: sql,
    encoding: "utf8",
  });
  return JSON.parse(out.split("\n").find((line) => line.startsWith("[")) ?? "[]");
};

/** The row kept for the answer to `question`, once the answer is written. */
const rowFor = async (question) => {
  let row;
  await until(a, async () => (row = prefills().find((one) => one.question === question)) !== undefined, 20_000);
  return row;
};

/** The files the chip over the chat box says are on screen. */
const chip = () => a.locator('[data-region="files-on-screen"] [data-path]').evaluateAll((all) => all.map((one) => one.getAttribute("data-path")));

/**
 * Ask, and watch the answer arrive: how long its bubble's text was at each
 * look, every 100 ms. More than a couple of lengths is an answer drawn as it
 * streamed, not all at once.
 */
const ask = async (question) => {
  const panel = a.locator('section[data-region="assistant"]');
  const answers = panel.locator('[data-from="assistant"]');
  // This answer's bubble is the one after those already there.
  const bubble = answers.nth(await answers.count());
  await panel.locator("textarea").first().fill(question);
  await panel.getByRole("button", { name: "Submit" }).click();
  const lengths = [];
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    await a.waitForTimeout(100);
    const length = (await bubble.innerText({ timeout: 1_000 }).catch(() => "")).length;
    if (length > 0 && length !== lengths.at(-1)) lengths.push(length);
    // Done: the button says Submit again, and the text has stopped changing.
    if (lengths.length > 0 && (await panel.getByRole("button", { name: "Submit" }).isVisible())) {
      await a.waitForTimeout(600);
      if ((await bubble.innerText()).length === lengths.at(-1)) break;
    }
  }
  return { answer: await bubble.innerText(), lengths };
};

try {
  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nasked with no file open");
  check(await a.locator('[data-region="no-files-on-screen"]').isVisible(), 'the chip says "no files in view"');
  const nothing = `What should I start with? (${stamp})`;
  const first = await ask(nothing);
  check(first.answer.length > 0, "the tutor answered", first.answer.slice(0, 80).replace(/\n/g, " "));
  const one = await rowFor(nothing);
  check(one !== undefined, "its prefill was kept");
  check(
    one?.decider === null ? one?.outcome === "rule" : ["decided", "nothing to decide", "late"].includes(one?.outcome),
    one?.decider === null ? "by the rule alone, with no decider" : `by the rule and ${one?.decider}`,
    `${one?.outcome}, decider ${one?.decider}`,
  );
  check(one && one.rule.length === 0, "and the rule sent nothing with it", JSON.stringify(one?.rule));

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\nasked with main.py open");
  await open(a, "main.py");
  await a.waitForSelector(".monaco-editor", { timeout: 40_000 });
  check(await until(a, async () => (await chip()).includes("main.py")), "the chip names main.py", JSON.stringify(await chip()));
  const about = `What does this program do? (${stamp})`;
  const second = await ask(about);
  check(second.lengths.length >= 3, "the answer streamed in", `its length at each look: ${second.lengths.join(", ")}`);
  const two = await rowFor(about);
  check(two?.on_screen?.includes("main.py"), "main.py was on screen with the question", JSON.stringify(two?.on_screen));
  check(two?.decider !== null || two?.outcome === "rule", "the rule decided, or the rule and a decider", `${two?.outcome}, decider ${two?.decider}`);
  check(two?.rule?.includes("text main.py"), "and main.py's text went with the question", JSON.stringify(two?.rule));
  check(Number.isInteger(two?.milliseconds), "and how long that took was kept", `${two?.milliseconds} ms`);
  const sentBadge = a.locator('[data-region="sent-files"] [data-path="main.py"]').last();
  check(
    await until(a, async () => ((await sentBadge.getAttribute("data-sent").catch(() => null)) ?? "").includes("text")),
    "under the question, main.py is marked as sent as text",
    String(await sentBadge.getAttribute("data-sent").catch(() => null)),
  );
  await sentBadge.click();
  const given = a.locator('[data-region="sent-reading"][data-path="main.py"] [data-region="sent-text"]');
  check(await until(a, async () => (await given.count()) > 0, 10_000), "and it opens to what the tutor was given");
  const givenText = (await given.first().innerText().catch(() => "")) ?? "";
  check(givenText.length > 0 && !/^Could not/.test(givenText), "which is main.py's text, read again", givenText.slice(0, 80).replace(/\n/g, " | "));
  await a.keyboard.press("Escape");

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nasked with a file too large for the rule open");
  const LARGE = `large_${stamp}.py`;
  // 400 lines of 39 characters: 15,600, past the rule's 12,000.
  const lines = Array.from({ length: 400 }, (_, n) => `value_${String(n).padStart(3, "0")} = ${String(n * 7).padStart(26, " ")}`);
  const text = lines.join("\n") + "\n";
  check(text.length > 12_000, `${LARGE} is ${text.length.toLocaleString("en-US")} characters`);
  check((await create(LARGE, text)) === 200, `${LARGE} was made`);
  await open(a, LARGE);
  check(await until(a, async () => (await chip()).includes(LARGE)), `the chip names ${LARGE}`, JSON.stringify(await chip()));
  const large = `What is in this file? (${stamp})`;
  await ask(large);
  const three = await rowFor(large);
  check(three?.on_screen?.includes(LARGE), `${LARGE} was on screen with the question`, JSON.stringify(three?.on_screen));
  check(three && !three.rule.some((one) => one.includes(LARGE)), "and the rule did not send its text", JSON.stringify(three?.rule));

  console.log("\nthe rows:");
  for (const row of prefills()) console.log(`  ${row.outcome.padEnd(6)} ${String(row.milliseconds).padStart(4)} ms  rule ${JSON.stringify(row.rule)}  chosen ${JSON.stringify(row.chosen)}  ← ${row.question}`);
  check(errors.length === 0, "no page errors", errors.join("; "));
} finally {
  await browser.close();
}
process.exit(finish());
