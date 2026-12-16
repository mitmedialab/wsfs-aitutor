/**
 * A shared file whose text mixes "\r\n" and "\n" makes the editor
 * and the shared document disagree by a character per odd line break, so an
 * edit that looks right on screen lands somewhere else in the saved copy --
 * and the saved copy is what runs.
 *
 * Two users, one shared workspace, one uploaded file that is mostly CRLF with
 * a single bare LF (the shape of the reported file). User A edits line 4 in the
 * editor; the file then prints its own saved text when run. Passes when what A
 * sees, what B sees and what actually ran all agree.
 *
 *   EMAIL_A=... EMAIL_B=... node browser/eol-drift.mjs
 */
import { launch, newContext, enroll, enter, openFile, files, editorText, APP } from "./agent.mjs";

const A = process.env.EMAIL_A ?? "dummy-a@example.edu";
const B = process.env.EMAIL_B ?? "dummy-b@example.edu";
const activity = "week-1-python";
const NAME = `mixed-${Date.now() % 100000}.py`;

const SOURCE = [
  'first_name = "x"\r\n',
  'last_name = "y"\n', // the odd one out
  'password = "z"\r\n',
  "if first_name != password and last_name != password:\r\n",
  '    print("ok")\r\n',
  "else:\r\n",
  '    print("no")\r\n',
  `print(repr(open("/home/pyodide/${NAME}").read()))`,
].join("");

enroll(A);
enroll(B);
const browser = await launch();
const pageA = await enter(await newContext(browser), { email: A, activity });

await pageA.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
await pageA.waitForTimeout(2000);
const link = await pageA.locator("input[readonly], input[value*='user=']").evaluateAll(
  (els) => els.map((e) => e.value).find((v) => v.includes("user=")),
);
await pageA.keyboard.press("Escape");
if (!link) throw new Error("no share link found");

await pageA.locator("input.picker").setInputFiles({
  name: NAME,
  mimeType: "text/x-python",
  buffer: Buffer.from(SOURCE),
});
await pageA.waitForFunction((n) => [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some((e) => e.getAttribute("aria-label") === n), NAME, { timeout: 30_000 });

const ctxB = await newContext(browser);
const pageB = await ctxB.newPage();
const url = new URL(link, APP);
await pageB.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(B)}&route=${encodeURIComponent(url.pathname + url.search)}`, { waitUntil: "domcontentloaded", timeout: 90_000 });
await pageB.waitForFunction(() => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0, undefined, { timeout: 120_000 });

await openFile(pageA, NAME);
await openFile(pageB, NAME);

// A, as a person: put the caret on line 4 and change `and` to `or`.
await pageA.locator(".monaco-editor").first().click();
await pageA.keyboard.press("Control+Home");
for (let i = 0; i < 3; i++) await pageA.keyboard.press("ArrowDown");
await pageA.keyboard.press("Home");
await pageA.keyboard.press("Home");
for (let i = 0; i < 26; i++) await pageA.keyboard.press("ArrowRight");
for (let i = 0; i < 3; i++) await pageA.keyboard.press("Shift+ArrowRight");
await pageA.keyboard.insertText("or");
await pageA.waitForTimeout(4000);

const line4 = (t) => t.split("\n").find((l) => l.includes("first_name !=")) ?? "<missing>";
const screenA = line4(await editorText(pageA));
const screenB = line4(await editorText(pageB));

await pageA.getByRole("button", { name: "Run", exact: true }).click();
await pageA.locator('[data-region="execution"]:not([data-ok="running"])').last().waitFor({ state: "attached", timeout: 180_000 });
await pageA.waitForTimeout(800);
const ran = await pageA.evaluate(() => {
  const region = document.querySelector('[data-region="outputs"]');
  const kids = [...region.children];
  const last = kids.map((k) => k.getAttribute("data-region")).lastIndexOf("execution");
  return kids.slice(last + 1).map((k) => k.innerText).join("\n");
});

const ranLine4 = (ran.match(/if first_name[^\\\n]*/) ?? ["<not in output>"])[0];
const norm = (s) => s.replace(/ /g, " ").replace(/\s+$/, "");
console.log(JSON.stringify({ file: NAME, A_screen: norm(screenA), B_screen: norm(screenB), ran: norm(ran).slice(0, 400), ranLine4: norm(ranLine4) }, null, 1));
const ok = norm(screenA) === norm(screenB) && norm(screenA) === norm(ranLine4) && !/Error/.test(ran);
console.log(ok ? "PASS: screen, collaborator and run agree" : "FAIL: screen and saved/run text disagree");
await browser.close();
process.exit(ok ? 0 : 1);
