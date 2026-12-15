/**
 * One JSON file, edited as text and as structure at once, in two tabs.
 *
 * Each tab is its own Yjs client in the file's room, so this is the design's
 * whole claim end to end, in the real app:
 *
 *   1. a `.tree.json` file opens with its structure beside the text
 *   2. a structured edit changes the text -- and is STORED on the server,
 *      which a write into the shared text is not unless it says so
 *   3. typing in the text changes the structure, in both tabs
 *   4. text that does not parse marks the broken part; the rest stays editable
 *   5. two tabs changing one number at the same moment end on one of the two
 *      values -- settled by every client the same way, never `2030` -- and
 *      text typed into a string meanwhile replaced from the tree goes with
 *      it, while two people typing into one string both keep their typing
 *   6. undo in the structure takes back that structure edit only
 *
 *   node e2e/browser/json-dual-editing.mjs      # from the repo root, with ./dev.sh up
 */
import { launch, newContext, enter, openFile, editorText, APP } from "./agent.mjs";
import { execSync } from "node:child_process";

const stamp = Date.now().toString(36);
const NAME = `config-${stamp}.tree.json`;
const INITIAL = '{\n  "name": "demo",\n  "count": 10,\n  "tags": ["a", "b"],\n  "nested": {"on": true}\n}';

const checks = [];
const check = (ok, what, detail = "") => {
  checks.push(ok);
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${detail ? ` -- ${detail}` : ""}`);
};
const until = async (page, predicate, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() > deadline) return false;
    await page.waitForTimeout(150);
  }
};

const browser = await launch();
try {
  const email = `json-${stamp}@example.edu`;
  const context = await newContext(browser);
  const first = await context.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await first.waitForTimeout(1500);
  await first.close();
  execSync(`./e2e/browser/enroll.sh ${email}`, { stdio: "ignore" });

  let authorization;
  let workspace;
  await context.route(/\/workspaces\/[^/]+\/(transactions|initialize)$/, async (route) => {
    authorization ??= route.request().headers().authorization;
    workspace ??= route.request().url().match(/\/workspaces\/([^/]+)\//)[1];
    await route.continue();
  });
  const errors = [];

  const a = await enter(context, { email, activity: "week-1-python" });
  a.on("pageerror", (error) => errors.push(`A: ${error.message}`));
  await a.waitForTimeout(2500);
  const api = () => `/backend/wsfs/workspaces/${workspace}`;

  // Make the file the way any client does: one create transaction.
  const created = await a.evaluate(
    async ({ api, authorization, name, content }) => {
      const uuid7 = () => {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        const ms = BigInt(Date.now());
        for (let i = 0; i < 6; i++) bytes[i] = Number((ms >> BigInt(8 * (5 - i))) & 0xffn);
        bytes[6] = (bytes[6] & 0x0f) | 0x70;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      };
      const response = await fetch(`${api}/transactions`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          op: "create",
          transaction: uuid7(),
          id: uuid7(),
          type: "file",
          name,
          parent: null,
          content: { type: "text", content },
        }),
      });
      return response.status;
    },
    { api: api(), authorization, name: NAME, content: INITIAL },
  );
  check(created === 200, "the .json file was created", `status ${created}`);

  const onServer = () =>
    a.evaluate(
      async ({ api, authorization, name }) => {
        const tree = await (
          await fetch(`${api}/initialize`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ outbox: [] }),
          })
        ).json();
        const entry = tree.entries.find((one) => one.name === name);
        const held = await (await fetch(`${api}/entries/${entry.id}/content`, { headers: { authorization } })).json();
        return held.content ?? "";
      },
      { api: api(), authorization, name: NAME },
    );

  // ── 1. It opens with its structure ────────────────────────────────────────
  console.log("\nopening a .json file");
  await a.waitForFunction(
    (name) =>
      [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some(
        (el) => el.getAttribute("aria-label") === name,
      ),
    NAME,
    { timeout: 30_000 },
  );
  await openFile(a, NAME);
  const tree = a.locator('[data-region="json-tree"]');
  check(await until(a, () => tree.isVisible()), "the structure is shown beside the text");
  const node = (page, path) => page.locator(`[data-region="json-tree"] [data-region="json-node"][data-path="${path}"]`).first();
  check((await node(a, "tags.1").count()) === 1, "the tree has the file's values", "tags.1 is there");

  // ── 2. A structured edit changes the text, and is stored ─────────────────
  console.log("\na structured edit");
  await node(a, "count").locator('[data-region="json-value"]').first().click();
  await a.locator('[data-region="json-value-input"]').fill("42");
  await a.keyboard.press("Enter");
  check(await until(a, async () => (await editorText(a)).includes('"count": 42')), "the text says what the structure did");
  check(await until(a, async () => (await onServer()).includes('"count": 42'), 20_000), "and the server stored it as a version");

  // ── 3. Typing changes the structure, in both tabs ────────────────────────
  console.log("\ntyping in the text, with a second tab open");
  const b = await enter(context, { email, activity: "week-1-python" });
  b.on("pageerror", (error) => errors.push(`B: ${error.message}`));
  await openFile(b, NAME);
  check(await until(b, () => b.locator('[data-region="json-tree"]').isVisible()), "the second tab shows the structure too");
  check(
    await until(b, async () => (await node(b, "count").locator('[data-region="json-value"]').first().innerText()) === "42"),
    "with the first tab's edit in it",
  );
  await a.locator(".monaco-editor").first().click();
  await a.keyboard.press("Control+End");
  // Just inside the closing brace: a new key, typed as a person would.
  await a.keyboard.press("ArrowUp");
  await a.keyboard.press("End");
  await a.keyboard.insertText(',\n  "typed": "by hand"');
  check(await until(b, async () => (await node(b, "typed").count()) === 1), "a key typed in tab A appears in tab B's structure");

  // ── 4. Broken text marks only the broken part ─────────────────────────────
  console.log("\ntext that does not parse");
  await a.keyboard.insertText(" oops");
  check(await until(b, () => b.locator('[data-region="json-problems"]').isVisible()), "the structure says the file has a problem");
  const locked = await node(b, "name").locator('[data-region="json-value"]').first().isDisabled();
  check(!locked, "values away from the problem can still be edited");
  await node(b, "name").locator('[data-region="json-value"]').first().click();
  await b.locator('[data-region="json-value-input"]').fill("still editable");
  await b.keyboard.press("Enter");
  check(await until(a, async () => (await editorText(a)).includes('"still editable"')), "and the edit lands while the problem is still there");
  for (let n = 0; n < 5; n++) await a.keyboard.press("Backspace");
  check(await until(b, async () => !(await b.locator('[data-region="json-problems"]').isVisible())), "fixing the text clears it");

  // ── 5. The same number, changed in both tabs at once ──────────────────────
  console.log("\nthe same number, changed in both tabs at the same moment");
  await node(a, "count").locator('[data-region="json-value"]').first().click();
  await a.locator('[data-region="json-value-input"]').fill("20");
  await node(b, "count").locator('[data-region="json-value"]').first().click();
  await b.locator('[data-region="json-value-input"]').fill("30");
  await Promise.all([a.keyboard.press("Enter"), b.keyboard.press("Enter")]);
  const countIn = async (page) => (await editorText(page)).match(/"count": (\d+)/)?.[1];
  check(
    await until(a, async () => ["20", "30"].includes(await countIn(a)) && (await countIn(a)) === (await countIn(b))),
    "both tabs end on one of the two values -- never both glued together",
    `A ${await countIn(a)}, B ${await countIn(b)}`,
  );
  const settledCount = await countIn(a);
  check(
    (await a.locator('[data-region="json-conflict"]').count()) === 0 && (await b.locator('[data-region="json-conflict"]').count()) === 0,
    "and nobody is asked to choose",
  );

  console.log("\ntext typed into a string while the tree replaces it");
  /** Put tab's Monaco cursor just after `needle`, the way a person would: Find, Enter, Escape, Right. */
  const after = async (page, needle) => {
    await page.locator(".monaco-editor").first().click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+f");
    await page.keyboard.insertText(needle);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await page.keyboard.press("ArrowRight");
  };
  await after(a, '"name": "still');
  await node(b, "name").locator('[data-region="json-value"]').first().click();
  await b.locator('[data-region="json-value-input"]').fill("from the tree");
  /**
   * One insertion, typed before tab A hears the replacement. (A person who
   * goes on typing after it reaches them types next to the NEW value --
   * they can see it -- and that is their edit, shown as a problem.)
   */
  await Promise.all([a.keyboard.insertText(" typed"), b.keyboard.press("Enter")]);
  const nameIn = async (page) => (await editorText(page)).match(/"name": ("(?:[^"\\]|\\.)*")/)?.[1];
  check(
    await until(a, async () => (await nameIn(a)) === '"from the tree"' && (await nameIn(b)) === '"from the tree"'),
    "replacing the value beats typing inside it, in both tabs",
    `A ${await nameIn(a)}, B ${await nameIn(b)}`,
  );

  console.log("\nboth tabs typing into one string at once");
  await after(a, '"by');
  await after(b, '"by hand');
  await Promise.all([a.keyboard.type(" A types here", { delay: 35 }), b.keyboard.type(" and B here", { delay: 35 })]);
  const typedIn = async (page) => (await editorText(page)).match(/"typed": ("(?:[^"\\]|\\.)*")/)?.[1];
  check(
    await until(a, async () => (await typedIn(a)) === '"by A types here hand and B here"' && (await typedIn(b)) === (await typedIn(a))),
    "both people's typing is kept, whole -- text merges",
    `A ${await typedIn(a)}, B ${await typedIn(b)}`,
  );

  // ── 6. Undo takes back the structure's own edit ───────────────────────────
  console.log("\nundo");
  await node(b, "tags").locator('[data-region="json-add"]').first().click({ force: true });
  check(await until(a, async () => (await editorText(a)).includes('["a", "b", "b"]') || (await editorText(a)).includes('["a", "b", ""]')), "adding an item to the list, in tab B");
  await b.locator('[data-region="json-undo"]').click();
  check(await until(a, async () => (await editorText(a)).includes('"tags": ["a", "b"]')), "undo in tab B takes it back, and only it", (await editorText(a)).match(/"tags": \[[^\]]*\]/)?.[0]);

  check(
    await until(a, async () => {
      const held = await onServer();
      return held.includes(`"count": ${settledCount},`) && held.includes('"tags": ["a", "b"]');
    }, 20_000),
    "the server ends on what both tabs show, once the debounced store has gone",
    (await onServer()).match(/"count": \d+/)?.[0],
  );
  if (process.env.SHOTS) {
    await node(b, "count").locator('[data-region="json-value"]').first().hover();
    await b.screenshot({ path: `${process.env.SHOTS}/json-tree.png` });
  }

  check(errors.length === 0, "no page errors", errors.slice(0, 3).join(" | "));
  console.log("\nfinal text on the server:\n" + (await onServer()));
} finally {
  await browser.close();
}

const passed = checks.filter(Boolean).length;
console.log(`\n${passed}/${checks.length} checks passed`);
process.exit(passed === checks.length ? 0 : 1);
