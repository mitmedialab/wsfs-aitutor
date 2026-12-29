/**
 * Whether the app serves the commit it is said to: every source file under
 * `frontend/src/lib` and `frontend/src/routes`, as the development server gives it,
 * against the commit's.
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
const names = git("-C", root, "ls-tree", "-r", "--name-only", commit, "frontend/src/lib", "frontend/src/routes")
  .split("\n")
  .filter((name) => /\.(ts|tsx|svelte|css)$/.test(name) && !name.endsWith(".d.ts"));

const ask = async (name) => {
  const answer = await fetch(`${APP}/${name.replace(/^frontend\//, "")}`);
  return answer.ok && answer.headers.get("content-type")?.includes("javascript") ? answer.text() : undefined;
};
/**
 * `?raw` answers with a module whose default is the file's text. A component is
 * NEVER asked for so: there are some that vite can't answer it for, and then it
 * lays its error over every page that is open, so that nothing there can be
 * clicked. A component's text is in its source map.
 */
const servedText = async (name) => {
  if (!name.endsWith(".svelte")) {
    const raw = await ask(`${name}?raw`);
    return raw && (await import(`data:text/javascript,${encodeURIComponent(raw)}`)).default;
  }
  const map = (await ask(name))?.match(/sourceMappingURL=data:application\/json;base64,(\S+)/)?.[1];
  return map && JSON.parse(Buffer.from(map, "base64")).sourcesContent[0];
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
