/**
 * Whether the app serves the commit it is said to: every source file under
 * `frontend/src/lib`, as the development server gives it, against the commit's.
 * Run it before a set of checks and after. No browser.
 *
 *   SERVED_COMMIT=<commit> node e2e/browser/served.mjs
 *
 * It says nothing of the backend or the documents' host, which run from images.
 */
import { execFileSync } from "node:child_process";
import { APP } from "./agent.mjs";

const commit = process.env.SERVED_COMMIT;
if (!commit) throw new Error("say which commit: SERVED_COMMIT=<commit>");
const git = (...args) => execFileSync("git", args, { cwd: import.meta.dirname, encoding: "utf8", maxBuffer: 2 ** 28 });
const root = git("rev-parse", "--show-toplevel").trim();
const names = git("-C", root, "ls-tree", "-r", "--name-only", commit, "frontend/src/lib")
  .split("\n")
  .filter((name) => /\.(ts|tsx|svelte|css)$/.test(name) && !name.endsWith(".d.ts"));

/** `?raw` answers with a module whose default is the file's text. */
const servedText = async (name) => {
  const answer = await fetch(`${APP}/${name.replace(/^frontend\//, "")}?raw`);
  const literal = (await answer.text()).match(/^export default (".*")/m)?.[1];
  return answer.ok && literal ? JSON.parse(literal) : undefined;
};
const others = [];
const unread = [];
for (let n = 0; n < names.length; n += 16)
  await Promise.all(
    names.slice(n, n + 16).map(async (name) => {
      const text = await servedText(name);
      if (text === undefined) unread.push(name);
      else if (text !== git("-C", root, "show", `${commit}:${name}`)) others.push(name);
    }),
  );
console.log(`${names.length - others.length - unread.length} of ${names.length} files are the commit's`);
if (others.length) console.log(`  served with another text: ${others.join(", ")}`);
if (unread.length) console.log(`  not served: ${unread.slice(0, 5).join(", ")}${unread.length > 5 ? ", ..." : ""}`);
process.exit(others.length || unread.length ? 1 : 0);
