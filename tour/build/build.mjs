/**
 * Builds the contributor's tour: `tour/guide/*.md`, in name order, into one
 * page at `tour/dist/index.html`, with the recordings beside it in
 * `tour/dist/videos/`.
 *
 *   (cd tour && npm install && npm run build)
 *
 * Three kinds of fenced block do more than show code:
 *
 *   ```snippet                          a piece of a real file, read now
 *   file: backend/wsfs/controller.py
 *   from: async def submit              the first line holding this text
 *   to: self._serial.release()          the first line after it holding this (kept)
 *   mark: asyncio.timeout               lines holding this are highlighted (repeatable)
 *   lines: 3                            instead of `to`: this many lines from `from`
 *   ```
 *
 *   ```run                              commands to copy and run, from the repo root
 *   ./backend/cli/quicktest.sh backend/wsfs/__tests__/held.py
 *   ```
 *
 *   ```video                            a recording from tour/videos/
 *   name: student-asks-the-tutor
 *   caption: What you see
 *   poster: 35                          the second whose picture shows before it plays
 *   ```
 *
 *   ```branch-diff                      what a branch changed in one file, against main
 *                                       (or against `base:`, a branch it is built on)
 *   branch: example/find-definition
 *   file: backend/llms/tutor/workspace.py
 *   ```
 *
 *   ```commit-diff                      what commits on main changed in one file:
 *   commits: 82fc472..bed2889           from the first commit to the second, as
 *   file: frontend/src/lib/kernels/cpp/CppKernel.ts   GitHub's compare shows it
 *   ```
 *
 * The page prints in black and white (`page.html`, `@media print`), with each
 * recording's still in its place; `pdf.mjs` makes that a file.
 *
 * A snippet whose file or text is gone FAILS THE BUILD, naming the chapter:
 * the guide quotes the code as it is, or does not build.
 *
 *   (cd tour && npm run check)          only that: every snippet is there. It writes
 *                                       nothing, and needs no recording, no ffmpeg,
 *                                       and none of the branches and commits that
 *                                       the diffs are of, which it leaves out.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Marked } from "marked";
import { createHighlighter } from "shiki";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const TOUR = path.resolve(HERE, "..");
const ROOT = path.resolve(TOUR, "..");
const GUIDE = path.join(TOUR, "guide");
const VIDEOS = path.join(TOUR, "videos");
const DIST = path.join(TOUR, "dist");
const CHECKS_ONLY = process.argv.includes("--check");
/**
 * Where a quoted file is on GitHub: this checkout's `origin`, read at build
 * time (so the published page links to whichever repository it was built
 * from, and no address is written down here).
 */
const REPO = (() => {
  let origin = "";
  try {
    origin = execFileSync("git", ["-C", ROOT, "remote", "get-url", "origin"]).toString().trim();
  } catch {
    // No origin: links go nowhere in particular, unless TOUR_REPO says.
  }
  // `owner/repo` at the end of any form a remote takes (https, ssh, or a
  // remote helper's `helper::owner/repo`); TOUR_REPO=owner/repo overrides.
  const named = process.env.TOUR_REPO ?? origin.match(/([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1];
  return named ? `https://github.com/${named}/blob/main` : "https://github.com";
})();

const LANGS = {
  ".py": "python",
  ".ts": "typescript",
  ".mjs": "javascript",
  ".js": "javascript",
  ".svelte": "svelte",
  ".sh": "bash",
  ".json": "json",
  ".md": "markdown",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sql": "sql",
  ".html": "html",
  ".css": "css",
  Caddyfile: "nginx",
};
const highlighter = CHECKS_ONLY
  ? { codeToHtml: () => "" }
  : await createHighlighter({ themes: ["night-owl"], langs: [...new Set(Object.values(LANGS)), "diff", "text"] });

const escape = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** `key: value` lines; a key given twice is a list. */
const fields = (text) => {
  const out = {};
  for (const line of text.split("\n")) {
    const at = line.indexOf(":");
    if (at < 0 || !line.trim()) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    out[key] = key in out ? [].concat(out[key], value) : value;
  }
  return out;
};
const list = (value) => (value === undefined ? [] : [].concat(value));

/** The most lines a listing has and is still kept on one printed page, a line too wide for the page counted as the lines it takes. */
const KEPT_WHOLE = 22;
const PRINTED_WIDTH = 80;
const long = (code) =>
  code.trimEnd().split("\n").reduce((lines, line) => lines + Math.max(1, Math.ceil(line.length / PRINTED_WIDTH)), 0) > KEPT_WHOLE ? " long" : "";

const highlight = (code, lang, marks = [], firstLine = 1) =>
  highlighter.codeToHtml(code, {
    lang,
    theme: "night-owl",
    transformers: [
      {
        line(node, line) {
          node.properties["data-line"] = String(firstLine + line - 1);
          const text = code.split("\n")[line - 1] ?? "";
          if (marks.some((mark) => text.includes(mark))) this.addClassToHast(node, "marked");
        },
      },
    ],
  });

const COPY = `<button class="copy" type="button" aria-label="Copy">Copy</button>`;

let chapter = "";
const failures = [];
let snippets = 0;
/** Each recording the guide shows, and the second of it that stands for it before it plays. */
const usedVideos = new Map();

const snippet = (spec) => {
  snippets += 1;
  const { file, from, to, lang, lines: count } = fields(spec);
  const marks = list(fields(spec).mark);
  const where = path.join(ROOT, file ?? "");
  if (!file || !fs.existsSync(where)) {
    failures.push(`${chapter}: no file ${file}`);
    return `<p class="broken">missing: ${escape(file)}</p>`;
  }
  const lines = fs.readFileSync(where, "utf8").split("\n");
  let start = 0;
  let end = lines.length - 1;
  if (from) {
    start = lines.findIndex((line) => line.includes(from));
    if (start < 0) failures.push(`${chapter}: ${file} has no line with ${JSON.stringify(from)}`);
  }
  if (to) {
    const after = lines.slice(Math.max(start, 0) + (from ? 1 : 0)).findIndex((line) => line.includes(to));
    if (after < 0) failures.push(`${chapter}: ${file} has no line with ${JSON.stringify(to)} after ${JSON.stringify(from)}`);
    end = Math.max(start, 0) + (from ? 1 : 0) + after;
  }
  if (count) end = Math.max(start, 0) + Number(count) - 1;
  for (const mark of marks) {
    if (!lines.slice(start, end + 1).some((line) => line.includes(mark)))
      failures.push(`${chapter}: ${file} lines ${start + 1}-${end + 1} hold no ${JSON.stringify(mark)}`);
  }
  if (start < 0 || end < start) return `<p class="broken">snippet not found in ${escape(file)}</p>`;
  // Drop the common indentation, so a method reads from the left edge.
  const picked = lines.slice(start, end + 1);
  const indent = Math.min(...picked.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  const code = picked.map((l) => l.slice(indent)).join("\n");
  const language = lang ?? LANGS[path.extname(file)] ?? LANGS[path.basename(file)] ?? "text";
  const range = start === end ? `L${start + 1}` : `L${start + 1}-L${end + 1}`;
  return `<figure class="code snippet${long(code)}">
<figcaption><a href="${REPO}/${escape(file)}#${range}" title="Open on GitHub">${escape(file)}<span>:${start + 1}${end > start ? `–${end + 1}` : ""}</span></a>${COPY}</figcaption>
${highlight(code, language, marks, start + 1)}
</figure>`;
};

/** What a branch changed in one file, against `base` (main, or for a branch since merged, the commit it started from): a worked example kept on a branch of its own. */
const branchDiff = (spec) => {
  const { branch, file, base = "main" } = fields(spec);
  let diff = "";
  try {
    diff = execFileSync("git", ["-C", ROOT, "diff", "--no-color", "-U2", `${base}...${branch}`, "--", file]).toString();
  } catch {
    failures.push(`${chapter}: no branch ${branch}`);
    return "";
  }
  if (!diff.trim()) failures.push(`${chapter}: ${branch} does not change ${file} (against ${base})`);
  const body = diff.split("\n").filter((line) => !/^(diff --git|index |--- |\+\+\+ )/.test(line)).join("\n").trimEnd();
  return `<figure class="code diff${long(body)}">
<figcaption><a href="${REPO.replace("/blob/main", `/compare/${escape(base)}...`)}${escape(branch)}" title="The branch">${escape(file)}<span> on ${escape(branch)}${base === "main" ? "" : `, against ${escape(base)}`}</span></a>${COPY}</figcaption>
${highlight(body, "diff")}
</figure>`;
};

/** What a range of main's commits changed in one file: a change merged from a branch, which need not be pushed. */
const commitDiff = (spec) => {
  const { commits = "", file } = fields(spec);
  const [from, to] = commits.split("..");
  let diff = "";
  try {
    diff = execFileSync("git", ["-C", ROOT, "diff", "--no-color", "-U2", from, to, "--", file]).toString();
    execFileSync("git", ["-C", ROOT, "merge-base", "--is-ancestor", to, "HEAD"]);
  } catch {
    failures.push(`${chapter}: ${commits} is not a range of this checkout's commits`);
    return "";
  }
  if (!diff.trim()) failures.push(`${chapter}: ${commits} does not change ${file}`);
  const body = diff.split("\n").filter((line) => !/^(diff --git|index |--- |\+\+\+ )/.test(line)).join("\n").trimEnd();
  return `<figure class="code diff${long(body)}">
<figcaption><a href="${REPO.replace("/blob/main", "/compare/")}${escape(from)}...${escape(to)}" title="The commits">${escape(file)}<span> in ${escape(from)}..${escape(to)}</span></a>${COPY}</figcaption>
${highlight(body, "diff")}
</figure>`;
};

const run = (code) => `<figure class="code run${long(code)}">
<figcaption><b>Try it</b><span>from the repository's root</span>${COPY}</figcaption>
${highlight(code.trimEnd(), "bash")}
</figure>`;

const video = (spec) => {
  const { name, caption, poster } = fields(spec);
  usedVideos.set(name, poster ?? "0.5");
  return `<figure class="video">
<video controls muted playsinline preload="metadata" poster="videos/${escape(name)}.jpg" src="videos/${escape(name)}.webm"></video>
<img class="still" src="videos/${escape(name)}.jpg" alt="">
${caption ? `<figcaption>${escape(caption)}</figcaption>` : ""}
</figure>`;
};

const marked = new Marked({
  renderer: {
    code({ text, lang }) {
      if (lang === "snippet") return snippet(text);
      if (lang === "run") return run(text);
      if (lang === "video") return video(text);
      if (CHECKS_ONLY && (lang === "branch-diff" || lang === "commit-diff")) return "";
      if (lang === "branch-diff") return branchDiff(text);
      if (lang === "commit-diff") return commitDiff(text);
      return `<figure class="code${long(text)}">${highlight(text, lang || "text")}</figure>`;
    },
    /** A path may break after a slash inside it; a short name with a hyphen in it (`--nightly`) not at all. */
    codespan({ text }) {
      const whole = /^[\w.-]{1,24}$/.test(text) ? ` class="whole"` : "";
      return `<code${whole}>${escape(text).replace(/(?<=[\w)}\]-])\/(?=[\w({[])/g, "/<wbr>")}</code>`;
    },
    heading({ tokens, depth }) {
      const text = this.parser.parseInline(tokens);
      const id = text
        .replace(/<[^>]+>/g, "")
        .toLowerCase()
        .replace(/&[a-z]+;/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      return `<h${depth} id="${id}">${text}</h${depth}>`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      // A repository path, written as one, goes to GitHub.
      const local = !/^[a-z]+:|^#/.test(href);
      const to = local ? `${REPO}/${href.replace(/^\.\//, "")}` : href;
      return `<a href="${escape(to)}"${title ? ` title="${escape(title)}"` : ""}>${text}</a>`;
    },
  },
});

const chapters = fs
  .readdirSync(GUIDE)
  .filter((name) => name.endsWith(".md"))
  .sort()
  .map((name) => {
    chapter = name;
    const source = fs.readFileSync(path.join(GUIDE, name), "utf8");
    const title = source.match(/^# (.+)$/m)?.[1] ?? name;
    const id = name.replace(/^\d+-/, "").replace(/\.md$/, "");
    const short = source.match(/^<!-- nav: (.+) -->$/m)?.[1] ?? title;
    return { id, title, short, html: marked.parse(source.replace(/^# .+$/m, "")) };
  });

if (failures.length) {
  console.error(`The guide quotes code that is not there:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
if (CHECKS_ONLY) {
  console.log(`${chapters.length} chapters: each of their ${snippets} snippets is in the code`);
  process.exit(0);
}

// ---- The recordings: one file each; people recorded together, side by side. ----
fs.mkdirSync(path.join(DIST, "videos"), { recursive: true });
for (const name of usedVideos.keys()) {
  const single = path.join(VIDEOS, `${name}.webm`);
  const target = path.join(DIST, "videos", `${name}.webm`);
  const together = path.join(VIDEOS, `${name}.json`);
  if (fs.existsSync(together)) {
    const { starts } = JSON.parse(fs.readFileSync(together, "utf8"));
    const people = Object.keys(starts);
    const inputs = people.flatMap((who) => ["-i", path.join(VIDEOS, `${name}-${who}.webm`)]);
    const scaled = people.map((_, i) => `[${i}:v]scale=960:-2,tpad=start_mode=clone:start_duration=${starts[people[i]]}[v${i}]`).join(";");
    const stamp = fs.existsSync(target) && fs.statSync(target).mtimeMs;
    const newest = Math.max(...people.map((who) => fs.statSync(path.join(VIDEOS, `${name}-${who}.webm`)).mtimeMs));
    if (stamp && stamp > newest) continue;
    console.log(`joining ${people.join(" and ")} into ${name}.webm`);
    execFileSync(
      "ffmpeg",
      ["-y", "-loglevel", "error", ...inputs, "-filter_complex", `${scaled};${people.map((_, i) => `[v${i}]`).join("")}hstack=inputs=${people.length}:shortest=0[out]`, "-map", "[out]", "-c:v", "libvpx-vp9", "-b:v", "1600k", "-deadline", "good", "-cpu-used", "4", target],
      { stdio: "inherit" },
    );
  } else if (fs.existsSync(single)) {
    fs.copyFileSync(single, target);
  } else {
    console.warn(`no recording ${name} yet: run node tour/record/${name}.mjs`);
  }
}

for (const [name, second] of usedVideos) {
  const recording = path.join(DIST, "videos", `${name}.webm`);
  if (!fs.existsSync(recording)) continue;
  const still = path.join(DIST, "videos", `${name}.jpg`);
  fs.rmSync(still, { force: true });
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", second, "-i", recording, "-frames:v", "1", "-q:v", "4", still]);
  // Past the end, ffmpeg writes no picture and calls that success.
  if (!fs.existsSync(still)) throw new Error(`${name} is over before its poster's second, ${second}`);
}

const nav = chapters.map((c) => `<a href="#${c.id}">${escape(c.short)}</a>`).join("");
const contents = chapters.map((c) => `<li><a href="#${c.id}">${c.title}</a><span data-page-of="${c.id}"></span></li>`).join("");
/** On paper, each chapter's name at the top of its pages. */
const running = chapters.map((c) => `@page ${c.id}{@top-left{content:${JSON.stringify(c.short)}}}#${c.id}{page:${c.id}}`).join("\n");
const body = chapters.map((c) => `<section id="${c.id}"><h1>${c.title}</h1>${c.html}</section>`).join("\n");
const page = fs
  .readFileSync(path.join(HERE, "page.html"), "utf8")
  .replace("<!--nav-->", nav)
  .replace("<!--contents-->", contents)
  .replace("/*running*/", () => running)
  .replace("<!--body-->", () => body)
  .replace("<!--built-->", escape(execFileSync("git", ["-C", ROOT, "log", "-1", "--format=%h, %cs"]).toString().trim()));
// Code that names the replacement character is quoted; hosts take a bare one for a broken file.
fs.writeFileSync(path.join(DIST, "index.html"), page.replaceAll("\ufffd", "&#xFFFD;"));
console.log(`built tour/dist/index.html: ${chapters.length} chapters, ${usedVideos.size} recordings`);
