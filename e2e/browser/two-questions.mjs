/**
 * Ask the tutor twice in one sitting, so the second question can be checked
 * for a cache read against the first. Prints both answers; the token counts
 * are read from `wsfs_chat_usage` afterwards.
 *
 *   EMAIL=agent@example.edu node browser/two-questions.mjs
 */
import { launch, newContext, enroll, enter, files, openFile, ask } from "./agent.mjs";

const EMAIL = process.env.EMAIL ?? "agent@example.edu";
const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";

enroll(EMAIL);
const browser = await launch();
try {
  const page = await enter(await newContext(browser), { email: EMAIL, activity: ACTIVITY });
  const names = await files(page);
  const file = names.find((n) => n.endsWith(".py") && !n.startsWith("__")) ?? names[0];
  await openFile(page, file);
  console.log("opened", file);
  const first = await ask(page, "In one sentence, what does this file do?");
  console.log("A1:", first.slice(0, 200));
  const second = await ask(page, "In one sentence, what would you change first?");
  console.log("A2:", second.slice(0, 200));
} finally {
  await browser.close();
}
