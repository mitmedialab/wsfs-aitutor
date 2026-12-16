/**
 * Typing the moment a file opens is stored.
 *
 * The first editor on a page takes a second or so to be fully set up (its
 * language server), and it is bound to the file's room long before that. What
 * a person typed in that second went into the room and ran, but nothing
 * noticed it was typing, so it was never stored: the server kept the starter
 * text. Waiting three seconds before typing hid it.
 *
 *   1. main.py, opened and typed in at once, then run: the run is what was typed
 *   2. and the server holds it, with no more typing
 *
 *   node e2e/browser/typed-at-once.mjs      # from the repo root, with the stack up
 */
import { runCode } from "./agent.mjs";
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, stored, open } = await session("typed-at-once", { tabs: 1 });
const [a] = pages;
const MAIN = "main.py";
const program = "print('typed at once')";

try {
  await open(a, MAIN);
  await a.waitForSelector(".monaco-editor", { timeout: 40_000 });
  // No wait: the editor has only just appeared.
  const printed = await runCode(a, program);
  check(printed.endsWith("typed at once"), "main.py, typed in the moment it opened, runs what was typed", printed.slice(-80));
  check(
    await until(a, async () => (await stored(MAIN)) === program, 15_000),
    "and the server has main.py as written",
    JSON.stringify((await stored(MAIN))?.slice(0, 80)),
  );
  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
} finally {
  await browser.close();
}
process.exit(finish());
