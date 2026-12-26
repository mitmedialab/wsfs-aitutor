# Driving the real app as an agent

How a coding agent gets into a running wsfs-aitutor workspace and _uses_ it — opens a
file, runs Python in the real in-browser kernel, asks the tutor a question — and
reads back what a person would see.

This is a companion to [`README.md`](README.md), which covers the two harnesses
that were here first. `browser/usage.mjs` signs a person in through the login
form and opens a workspace by its link, because it is testing the thing a person
does. This is the other shape: get into **one known workspace in as few moves as
possible**, then use it.

Everything below was arrived at by watching it fail. The gotchas are not
hypothetical — each one cost a run.

---

## The short version

```bash
./dev.sh                                        # backend :8001, app :5173
cd e2e && npm install                           # playwright-core only; browser already cached
./browser/enroll.sh you-agent@example.edu      # once per user
EMAIL=you-agent@example.edu node browser/drive.mjs
```

Several worktrees can run a stack at once: every container name, the compose
project and the host ports derive from an id (the worktree's directory name, or
`./dev.sh --id NAME`; see `backend/cli/instance.sh`). Stop yours with
`./dev.sh down` -- its dev.sh, leftover vite servers and containers; the database
directory is kept. `enroll.sh` and the backend scripts follow the same id.

`browser/eol-drift.mjs` is the two-user regression test for mixed CRLF/LF
text drifting between the editor and the saved copy.

`drive.mjs` prints a checklist and exits non-zero if any step did not really
happen, so it doubles as a smoke test:

```
signing in as you-agent@example.edu → /app/?activity=week-1-python
  ok    workspace opened — files: ["main.py"]
  ok    file opened — main.py
  ok    code ran in pyodide — agent-mtupp9cy 42
  ok    pyodide runtime came from the CDN — 49 requests, all 200
  ok    tutor answered — "print displays (outputs) whatever values you pass it…"

5/5 checks passed
```

Write your own against [`browser/agent.mjs`](browser/agent.mjs):

```js
import {
  launch,
  newContext,
  enter,
  files,
  openFile,
  runCode,
  ask,
} from "./browser/agent.mjs";

const browser = await launch();
const page = await enter(await newContext(browser), {
  email: "you-agent@example.edu",
  activity: "week-1-python", // a slug the development seed makes
});

await openFile(page, "main.py");
console.log(await runCode(page, "print(sum(range(10)))")); // "45"
console.log(await ask(page, "Why is my loop off by one?"));
await browser.close();
```

---

## Signing in: use `/dev/session`, not the login form

`backend/routes/dev.py` has a route built for exactly this. One `GET` creates
the user if they are new, sets the same cookie the real login sets, and `303`s
to wherever you asked to land:

```
http://localhost:5173/backend/dev/session?email=<email>&route=%2Fapp%2F%3Factivity%3Dweek-1-python
```

That replaces a form fill, a checkbox, and a redirect — and it cannot break when
the login page is restyled.
`route` carries its own query string, so it has to arrive percent-encoded.

Two things to know:

- It exists **only** under `ENVIRONMENT=development`. `routes/dev.py` raises at
  import if that is not set, deliberately, so it cannot be shipped by accident.
  On a deployed server, an agent signs in with a token an admin issued
  instead: see [AGENT-LOGIN.md](../AGENT-LOGIN.md).
- The cookie is `Secure`. Browsers accept that over `http://localhost` but drop
  it silently over a LAN address, which presents as a redirect loop rather than
  as an auth failure.

## Enrollment is the one thing with no route

A user who is not enrolled in the course gets a workspace that renders the
single word **`Forbidden`**. `/dev/session` will happily create the user and
sign them in first, so this looks like a broken app rather than a missing row.

Enrollment is exposed only behind a platform admin's session, and being a
platform admin is itself a database flag — so bootstrapping one to make one row
costs more than making the row. [`browser/enroll.sh`](browser/enroll.sh) does it:

```bash
./e2e/browser/enroll.sh agent@example.edu                 # defaults to Intro to Programming
./e2e/browser/enroll.sh agent@example.edu "Another Course"
./e2e/browser/enroll.sh agent@example.edu "Intro" instructor   # a role in that course: student (default), assistant, instructor
./e2e/browser/enroll.sh --list                             # courses and activity slugs
```

It is idempotent, and the user need not exist yet — it mints them via
`/dev/login` first.

## `/app/` is the workspace

The frontend on :5173 serves it, as well as `/login` and `/admin`, from one dev
server. It needs `?activity=<slug>` and the user enrolled in that activity's
course: the development seed makes `week-1-python` and `week-1-cpp` in "Intro
to Programming".

---

## The five things that will waste your afternoon

### 1. Pyodide, the CDN, and the proxy's CA

**This is the one that looks like an application bug and is not.**

The Python kernel is not bundled. `pyodide/instance.ts` fetches its runtime at
first run from `https://cdn.jsdelivr.net/pyodide/v<version>/full/` —
`pyodide.asm.wasm`, `python_stdlib.zip`, `pyodide-lock.json`. Every byte leaving
this container is TLS-intercepted by the devcontainer proxy, whose CA **Chromium
has never heard of**, because Playwright's browser carries its own trust store
and ignores the system one that `curl` and `git` use.

Without the workaround, the first Run fails with a bare `TypeError: Failed to
fetch` from inside a web worker. Nothing points at TLS.

`agent.mjs` says it two ways, because they cover different traffic and this app
needs both:

```js
chromium.launch({ args: ["--ignore-certificate-errors", ...] })   // the browser process
browser.newContext({ ignoreHTTPSErrors: true })                    // requests Playwright routes
```

Without such a proxy both are unnecessary and harmless. **Verify it
rather than assuming it** — `drive.mjs` asserts that jsdelivr was actually hit
and every response was a 200, which is the difference between "pyodide loaded"
and "pyodide silently fell back".

A healthy first run makes about 10 jsdelivr requests, or about 30 when something
in the workspace plots and matplotlib is loaded too. Zero means the kernel never
started; a mix of statuses means the proxy refused a host.

### 2. The file tree is shadow DOM, and the names are shredded

The explorer is a `<file-tree-container>` with an **open** shadow root, and
inside it each name is rendered as _stem + ellipsis + extension, each duplicated
for measurement_. `demo.py` is on screen as the text:

```
demo.demo.……pypy
```

So `getByText("demo.py")` matches **nothing**, for a file you are looking
straight at — and `document.body.innerText` never contains the filenames at all,
because `innerText` does not cross a shadow boundary. Both failures read as "the
tree has not rendered yet", so the instinct is to raise the timeout, which never
helps.

Every row is a `<button role="treeitem">` carrying the real name twice:

```html
<button
  role="treeitem"
  aria-label="demo.py"
  data-item-path="demo.py"
  data-item-type="file"
></button>
```

Use the accessible name — Playwright pierces open shadow roots for roles and CSS:

```js
await page.getByRole("treeitem", { name: "demo.py", exact: true }).click();
```

`files(page)` in `agent.mjs` lists them by reading `aria-label` off every
`treeitem`, for the same reason.

### 3. A run's output is a _slice_, not an element

`[data-region="execution"]` is only a **header** — `Run 1`, a timestamp, a
`data-ok` flag. The printed lines are its **siblings**, not its children, inside
`[data-region="outputs"]`:

```html
<div data-region="execution" data-run="1" data-ok="true">
  <span>Run 1</span><span>23:09:05</span>
</div>
<div style="white-space: pre-wrap">tick 0</div>
<div style="white-space: pre-wrap">tick 1</div>
<div data-region="execution" data-run="2" …>← the next run starts here</div>
```

Two consequences:

- **Reading the element gets you a timestamp and nothing else.** The output is
  everything between this run's header and the next one.
- **The panel keeps every run since the workspace was made.** Read the whole
  region and you will report the _previous_ run's output as this one's — which
  is exactly what a passing-then-failing test looks like.

**Wait on `data-ok`, which is the real signal.** The header carries
`data-ok="running"` and flips to `"true"`/`"false"` when the kernel is done. Two
lesser signals look tempting and are both wrong: the header appears the instant
Run is clicked, so `waitFor({ state: "attached" })` returns immediately with an
empty string; and waiting for the output to _stop growing_ hangs for the whole
timeout on a program that correctly prints nothing — which, since a run no
longer echoes its last expression, is an ordinary thing for a program to do.
Keep the timeout in minutes: a cold first run downloads the runtime first.

### 4. Never `keyboard.type` code into Monaco

Two failures, one after the other, and the second is silent.

`keyboard.type` sends real key events, so Monaco auto-indents as it would for a
person: after `for i in range(4):` it adds its own indent on top of the one in
your string, and around a dedent it can swallow the newline outright. Four lines
of ordinary Python arrive as `iprint(...)` and a `NameError` about a program you
never wrote.

`keyboard.insertText` fixes the mangling and not the indenting. It pastes in one
event, and Monaco still re-indents what it takes for a continuation — a
`print(...)` written flush left after a `for` block quietly becomes the last
statement _inside_ the loop. The code runs, prints four times instead of once,
and nothing reports that what ran was not what you sent. That one cost a green
test that was exercising the wrong program.

`write(page, code)` in `agent.mjs` does it a line at a time, clearing the indent
Monaco offers before writing the line's own (`Shift+Home` twice — the first
press is "smart" and stops at the first non-space). Verified round trip: what
goes in is what `editorText` reads back, dedents included. There is no global
`monaco` on the page, so setting the model directly is not an option.

### 5. The workspace is persistent — replace, do not append

A workspace is real server state: the same file, with the same contents, next
time that user signs in. Appending code is the obvious move and it means the
fifth run of your harness executes **five copies** of your snippet. That is how
this shows up:

```
tick 0
tick 0
tick 1
tick 2
tick 1
tick 0     ← three runs' worth, interleaved and unattributable
```

`runCode` therefore **replaces** the file by default (`Control+A`, then type).
Pass `{ append: true }` if you actually mean to add.

The same persistence applies to the tutor: the assistant panel holds the whole
conversation across sessions, so match the **last** occurrence of your question,
never the first. (`ask()` uses `lastIndexOf` for exactly this.)

---

## Smaller things worth knowing

**Two elements carry `data-region="assistant"`** — a wrapping `div` and the
panel `section`. An unqualified locator is a Playwright strict-mode violation,
not a useful error. Use `section[data-region="assistant"]`.

**Monaco renders a space as a non-breaking space**, so text plainly on screen
fails `includes()` against the string that was typed. Normalize ` ` before
comparing. Monaco also mounts more than once — the file, the chat attachment,
the whiteboard — so read _every_ `.view-lines` and join, rather than trusting
`.first()`. (Both are inherited from `usage.mjs`; they have not changed.)

**An editor takes no keys until its file's document is here,** usually well under
a second after the text shows. `openFile` waits for longer than that. A script
that types sooner has its first keys refused.

**Do not hardcode the Chromium path.** Playwright caches a browser per build
number _and_ per architecture; this container has `chromium-1234/chrome-linux`
and `chromium-1243/chrome-linux-arm64` side by side. `agent.mjs` finds the
newest that exists. `CHROME=/path/to/chrome` overrides.

**`BROWSER=webkit` runs a script in Safari's engine,** Playwright's build of it,
which is not Safari itself but refuses what Safari refuses:

```bash
cd e2e && npx playwright-core install webkit && sudo npx playwright-core install-deps webkit
BROWSER=webkit APP=https://<where-the-app-is> node e2e/browser/cards.mjs
```

It needs the app over https. Over plain `http://localhost` it drops the session
cookie, which is marked `Secure`, and nobody is ever signed in; Chromium makes
an exception for localhost. Any certificate will do. Run the installer from
`e2e/`, too: a different version of Playwright's deletes this one's browsers.

**Click `.monaco-editor`, not the `.view-lines` inside it.** The lines are as
tall as the whole file. Playwright scrolls them "into view" first, the editor
scrolls with them, and the point to click ends up above the window: the click
then waits its 30 seconds and says that `<html>` intercepts it. It happens now
and then in Safari's engine, on a file longer than its pane.

**Cutting a page's connection reloads the page, in development only.** Vite's
own client notices its socket close and reloads as soon as the server answers
again, so a script that drops every connection (through a proxy, say) tests
somebody opening the app afresh, not a page that lived through the cut. To
keep the page, hold that socket open before opening it:
`await context.routeWebSocket(/localhost:5173\/\?token/, () => {})`.

**`data-region` is the stable selector vocabulary.** The workspace labels its
structure: `explorer`, `tree`, `file`, `file-toolbar`, `runner`, `run`, `clear`,
`run-history`, `outputs`, `execution`, `assistant`, `files-on-screen`,
`screen-file-runs`, `no-files-on-screen`, `problem-header`,
`workspace-identity`, `header`, `shell`. Under a question asked, `sent-files`
holds a badge per file (`data-path`, `data-where` = screen, behind or
elsewhere, `data-sent` = text, picture or run); one that went opens
`sent-reading`, its text in `sent-text`. A read the tutor made itself is a
`tool-read` `<details>`, its result in `tool-read-result`.
Prefer these over class names.

### Known noise, and which of it is real

- `net::ERR_ABORTED …/collaboration/rooms/watch` and `…/chat/stream` on shutdown are the app's own
  long-poll connections being canceled when the browser closes. Expected.
- `liveblocks.io/loading.svg` is blocked by COEP — it sends no
  `Cross-Origin-Resource-Policy` header and the app sets `require-corp` because
  pyodide needs it. Cosmetic, happens in production too, genuinely broken.
- `cdn.tldraw.com` fonts return **502 from the devcontainer proxy**, so they
  cannot be judged from in here. Check outside the container before concluding
  anything about them.

---

## Cleaning up

Test users are ordinary rows, but **deleting one is not a single statement**:
the database refuses to delete what holds somebody's work (`ON DELETE
RESTRICT`), so it goes from the leaves up. A script does that:

```bash
./backend/cli/delete-people.sh 'agent-%@example.edu'
```

The text files were created with stays behind in `wsfs_texts`. It belongs to
no user: one row serves every file created with that text, and nothing
deletes it.

If you pipe SQL into `docker exec … psql` yourself, give it `-i`. Without it
`docker exec` does not forward stdin, and a heredoc runs nothing at all while
reporting no error — which looks exactly like a `DELETE` that matched no rows.

## Files

|                                                                                |                                                                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| [`browser/agent.mjs`](browser/agent.mjs)                                       | the library — `launch`, `enter`, `files`, `openFile`, `write`, `runCode`, `ask`, `editorText` |
| [`browser/drive.mjs`](browser/drive.mjs)                                       | end-to-end proof and smoke test; exits non-zero on any failed check                  |
| [`browser/enroll.sh`](browser/enroll.sh)                                       | enroll a user in a course; `--list` shows courses and activity slugs                  |
| [`browser/lib.mjs`](browser/lib.mjs), [`browser/usage.mjs`](browser/usage.mjs) | the older harness — login form, multi-person collaboration         |
