/**
 * Real browsers doing the thing the guarantee is about: type into a file,
 * reload the tab, and check the typing is still there. A reload is the honest
 * test -- everything in memory is gone, so what comes back is what actually
 * reached the server, or was replayed out of the outbox that survived it.
 */
import { launch, signIn, openWorkspace, treeShown } from "./lib.mjs";
import { enroll, openFile, recording } from "./agent.mjs";

const PEOPLE = Number(process.env.PEOPLE ?? 3);
const ACTIVITY = process.env.ACTIVITY ?? "week-1-python";
const FILE = process.env.FILE ?? "main.py";
const SHARED = process.env.SHARED === "1";
/** This run, in the people's emails. */
const RUN = Date.now().toString(36);
/**
 * Everybody in their own workspace for the activity -- or, with SHARED=1, the
 * first person in theirs and everybody else following the link they share.
 */
const OWN = `/app/?activity=${ACTIVITY}`;

/** The link the Share button hands out, read off the popover it opens. */
const shareLink = async (page) => {
  await page.locator("button[data-slot=popover-trigger]").filter({ hasText: /^\s*Share\s*$/ }).click();
  await page.waitForTimeout(2000);
  const link = await page
    .locator("input[readonly], input[value*='user=']")
    .evaluateAll((els) => els.map((e) => e.value).find((v) => v.includes("user=")));
  await page.keyboard.press("Escape");
  if (!link) throw new Error("no share link found");
  return link;
};

const dismiss = async (page) => {
  for (const name of ["Try it out!", "Close"]) {
    await page.getByRole("button", { name }).click({ timeout: 2500 }).catch(() => {});
    await page.waitForTimeout(500);
  }
};

/**
 * What the editor is showing.
 *
 * Read off `.view-lines` rather than the page body: Monaco renders into
 * absolutely-positioned spans that `innerText` on an ancestor does not
 * gather, so checking the body reports every file as empty and every save as
 * lost. That false negative is more expensive than the real bug would be.
 */
const shown = async (page, waitFor, within = 12_000) => {
  const until = Date.now() + within;
  for (;;) {
    // EVERY editor on the page, not the first: the chat attachment and the
    // whiteboard mount their own Monaco, and `.first()` picks whichever the
    // DOM happens to order first -- reporting an empty one as the file.
    const all = await page
      .locator(".view-lines")
      .allInnerTexts()
      .catch(() => []);
    /**
     * Monaco renders a space as a NON-BREAKING space, so text that is plainly
     * there on screen fails `includes` against the string that was typed.
     * Normalising is the difference between this reporting a save and
     * reporting it lost -- which it did, three runs in a row.
     */
    const text = all.join("\n").replace(/\u00a0/g, " ");
    if (waitFor === undefined || text.includes(waitFor) || Date.now() > until) return text;
    await page.waitForTimeout(500);
  }
};

/**
 * Open `FILE` from the tree and wait for the editor to mount. By its label:
 * the tree draws a name in pieces, so its text is not the file's name. See
 * `files` in agent.mjs.
 */
const open = async (page) => {
  await dismiss(page);
  await openFile(page, FILE);
};

const main = async () => {
  const browser = await launch();
  const problems = [];
  const sessions = [];

  for (let n = 0; n < PEOPLE; n += 1) {
    // Not `loadtest-browsers-*`: setup.py gives those a second, named
    // workspace in the same activity, and a link to somebody's workspace for
    // an activity has to mean exactly one. New people every run: the same
    // ones would append to one file run after run until the marks were past
    // the lines Monaco draws, and read as lost.
    const email = `loadtest-usage-${RUN}-${n}@example.edu`;
    enroll(email);
    const context = await browser.newContext({ viewport: { width: 1400, height: 950 }, ...recording({ width: 1400, height: 950 }) });
    const page = await signIn(context, email);
    page.on("pageerror", (e) => problems.push(`${email}: ${String(e).slice(0, 110)}`));
    page.on("response", (r) => {
      if (r.status() >= 500) problems.push(`${email}: ${r.status()} ${r.url().slice(0, 70)}`);
    });
    // Name what actually failed, rather than reporting a bare "Failed to fetch".
    page.on("requestfailed", (r) =>
      problems.push(`REQUEST FAILED ${r.failure()?.errorText ?? "?"} ${r.url().slice(0, 110)}`),
    );
    sessions.push({ email, page, n, mark: `# typed-by-${n}-${Date.now().toString(36)}` });
  }
  console.log(`signed in: ${sessions.length}/${PEOPLE}`);

  let link;
  for (const s of sessions) {
    try {
      await openWorkspace(s.page, SHARED && s.n > 0 ? link : OWN);
      if (SHARED && s.n === 0) link = await shareLink(s.page);
      await open(s.page);
      await s.page.locator(".monaco-editor").first().click();
      await s.page.keyboard.press("Control+End");
      await s.page.keyboard.press("Enter");
      await s.page.keyboard.type(s.mark, { delay: 15 });
      s.typed = true;
      console.log(`  [${s.n}] typed into ${FILE}: ${s.mark}`);
    } catch (error) {
      problems.push(`${s.email}: could not type — ${String(error).slice(0, 100)}`);
      await s.page.screenshot({ path: `stuck-${s.n}.png` }).catch(() => {});
      console.log(`  [${s.n}] STUCK before typing (see stuck-${s.n}.png)`);
    }
  }

  console.log("waiting for the save debounce and round trip...");
  await sessions[0].page.waitForTimeout(15_000);

  console.log("reloading every tab");
  let kept = 0;
  for (const s of sessions) {
    if (!s.typed) continue;
    await s.page.reload({ waitUntil: "domcontentloaded", timeout: 90_000 });
    await treeShown(s.page);
    await s.page.waitForTimeout(9_000);
    await open(s.page).catch(() => {});
    const text = await shown(s.page, s.mark);
    const survived = text.includes(s.mark);
    console.log(`  [${s.n}] ${survived ? "SURVIVED" : "LOST"}  ${s.mark}`);
    if (survived) kept += 1;
    else await s.page.screenshot({ path: `lost-${s.n}.png` });
  }

  if (SHARED) {
    console.log("\ndoes each collaborator see the others' typing?");
    for (const s of sessions) {
      const text = await shown(s.page);
      const seen = sessions.filter((o) => text.includes(o.mark)).map((o) => o.n);
      console.log(`  [${s.n}] sees marks from ${JSON.stringify(seen)} of ${sessions.length}`);
    }
  }

  const typed = sessions.filter((s) => s.typed).length;
  console.log(`\ntyped in ${typed}/${sessions.length} tabs, survived reload in ${kept}`);
  const unique = [...new Set(problems)];
  console.log(`problems: ${unique.length}`);
  for (const line of unique.slice(0, 8)) console.log(`  ! ${line}`);
  await browser.close();
  process.exit(typed > 0 && kept === typed ? 0 : 1);
};

await main();
