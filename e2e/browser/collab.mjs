/**
 * What every two-tab collaboration check needs: one user signed in and
 * enrolled, files made through the real transactions route, what the server
 * stored read back, and checks that print as they go.
 *
 * Two tabs of one user are two Yjs clients in each file's room -- exactly
 * what two people are, as far as a shared text is concerned.
 */
import { launch, newContext, enroll, enter, APP } from "./agent.mjs";

export const checks = [];
export const check = (ok, what, detail = "") => {
  checks.push(Boolean(ok));
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${detail ? ` -- ${detail}` : ""}`);
  return Boolean(ok);
};
/** Ends an error that Monaco's worker for colors made, not the app: it can lose count when a text changes before its first colors are back. */
export const COLORS = " (Monaco's worker for colors)";
export const until = async (page, predicate, timeout = 15_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const isSo = await predicate().catch((reason) => {
      // For want of memory, as a rule. It will never be so, and is no fault of the app's.
      if (/crashed/.test(reason)) throw reason;
      return false;
    });
    if (isSo) return true;
    if (Date.now() > deadline) return false;
    await page.waitForTimeout(150);
  }
};
export const finish = () => {
  const passed = checks.filter(Boolean).length;
  console.log(`\n${passed}/${checks.length} checks passed`);
  return passed === checks.length ? 0 : 1;
};

/**
 * A fresh user, enrolled, with `tabs` tabs in their workspace, and the
 * means to make and read files as the app does.
 */
export const session = async (prefix, { tabs = 2, browser, activity = "week-1-python" } = {}) => {
  browser ??= await launch();
  const stamp = Date.now().toString(36);
  const email = process.env.EMAIL ?? `${prefix}-${stamp}@example.edu`;
  const context = await newContext(browser);
  const first = await context.newPage();
  await first.goto(`${APP}/backend/dev/session?email=${encodeURIComponent(email)}&route=%2Fapp%2F`, {
    waitUntil: "domcontentloaded",
    timeout: 90_000,
  });
  await first.waitForTimeout(1500);
  await first.close();
  enroll(email);

  /**
   * MODEL=<id> runs the tutor on that model, as somebody testing a model
   * would: `/workspace/default?model=` makes the workspace answer with it, and
   * the tutor panel asks with whatever the workspace answered. A model not
   * offered is refused (422), not swapped for the configured one.
   */
  if (process.env.MODEL)
    await context.route(/\/workspace\/default\?/, (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("model", process.env.MODEL);
      return route.continue({ url: url.href });
    });

  let authorization;
  let workspace;
  await context.route(/\/workspaces\/[^/]+\/(transactions|initialize)$/, async (route) => {
    // The latest one: a session's token is renewed, and the first one stops working after a while.
    authorization = route.request().headers().authorization ?? authorization;
    workspace ??= route.request().url().match(/\/workspaces\/([^/]+)\//)[1];
    await route.continue();
  });
  const errors = [];
  const pages = [];
  for (let n = 0; n < tabs; n++) {
    const page = await enter(context, { email, activity });
    const name = String.fromCharCode(65 + n);
    page.on("pageerror", (error) => {
      errors.push(`${name}: ${error.message}${/TextMateWorkerTokenizer/.test(error.stack) ? COLORS : ""}`);
      if (process.env.STACKS) console.log(`        ${new Date().toISOString()} ${name}: ${error.stack}`);
    });
    pages.push(page);
  }
  await pages[0].waitForTimeout(2500);
  const api = () => `/backend/wsfs/workspaces/${workspace}`;

  /** Make a file the way any client does: one `create` transaction. */
  const create = (name, content = "") =>
    pages[0].evaluate(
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
      { api: api(), authorization, name, content },
    );

  /** What the server has stored for a file, as text: now, or in the version a transaction wrote. */
  const stored = (name, version) =>
    pages[0].evaluate(
      async ({ api, authorization, name, version }) => {
        const tree = await (
          await fetch(`${api}/initialize`, {
            method: "POST",
            headers: { authorization, "content-type": "application/json" },
            body: JSON.stringify({ outbox: [] }),
          })
        ).json();
        const entry = tree.entries.find((one) => one.name === name);
        if (!entry) return undefined;
        const query = version ? `?content=${version}` : "";
        const held = await (await fetch(`${api}/entries/${entry.id}/content${query}`, { headers: { authorization } })).json();
        return held.content ?? "";
      },
      { api: api(), authorization, name, version },
    );

  /** Wait for a file to be in a tab's explorer, and open it. */
  const open = async (page, name) => {
    await page.waitForFunction(
      (name) =>
        [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])].some(
          (el) => el.getAttribute("aria-label") === name,
        ),
      name,
      { timeout: 30_000 },
    );
    await page.getByRole("treeitem", { name, exact: true }).click({ timeout: 30_000 });
  };

  /**
   * With a file's history open, put back the newest version whose text
   * satisfies `is`: resolves to that text, or `undefined` when none does. One
   * that `is` throws on (JSON not whole at that moment) is passed over.
   */
  const restore = async (page, name, is) => {
    const isWanted = (text) => {
      try {
        return is(text);
      } catch {
        return false;
      }
    };
    const rows = page.locator('[data-region="version"]');
    for (let n = 0; n < (await rows.count()); n++) {
      const transaction = await rows.nth(n).getAttribute("data-transaction");
      const text = await stored(name, transaction);
      if (!isWanted(text)) continue;
      await rows.nth(n).click();
      await page.locator(`[data-region="version-pane"][data-transaction="${transaction}"] [data-region="restore"]`).click();
      await page.locator('[role="dialog"]').waitFor({ state: "detached", timeout: 30_000 });
      return text;
    }
    return undefined;
  };

  return { browser, context, email, pages, errors, create, stored, open, restore, stamp };
};

/** Open the history of the file in front, with every burst of saves in it opened up. */
export const openHistory = async (page) => {
  await page.locator('[data-region="history-offer"]:visible').first().click();
  await page.locator('[data-region="version"]').first().waitFor({ timeout: 20_000 });
  for (const more = page.locator('[data-region="show-saves"]'); (await more.count()) > 0; ) await more.first().click();
};
