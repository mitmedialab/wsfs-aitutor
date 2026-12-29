/**
 * What every tour recording shares: a browser, a recorded page per person, a
 * visible pointer and a caption line drawn into the page (a headless browser's
 * video shows neither a cursor nor anything to read), and moves slow enough
 * to follow.
 *
 *   const stage = await Stage.open("student-runs-code");
 *   const ada = await stage.person("ada", signInLink(...));
 *   await ada.caption("Ada opens the lab's link");
 *   await ada.click(ada.page.getByRole("button", { name: "Run" }));
 *   await stage.close();   // videos land in tour/videos/<name>[-<person>].webm
 *
 * The browser is the e2e harness's (`e2e/browser/agent.mjs`'s `launch`):
 * it finds the cached Chromium and carries the flags a devcontainer needs.
 */
import fs from "node:fs";
import path from "node:path";
import { launch } from "../../e2e/browser/agent.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
export const VIDEOS = path.resolve(HERE, "../videos");
export const VIEWPORT = { width: 1440, height: 900 };

/** Drawn into every document the page opens: a pointer that follows the mouse, a ring on each click, and a caption bar. */
const OVERLAY = () => {
  const install = () => {
    if (document.getElementById("tour-pointer")) return;
    const style = document.createElement("style");
    style.textContent = `
      #tour-pointer{position:fixed;left:0;top:0;width:22px;height:22px;margin:-3px 0 0 -3px;z-index:99999;pointer-events:none;transition:transform 40ms linear}
      #tour-pointer svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
      .tour-ring{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border:3px solid #ff2e7e;border-radius:50%;z-index:99998;pointer-events:none;animation:tour-ring .6s ease-out forwards}
      @keyframes tour-ring{from{transform:scale(.4);opacity:1}to{transform:scale(1.6);opacity:0}}
      #tour-caption{position:fixed;left:50%;top:64px;transform:translateX(-50%);max-width:min(1100px,90vw);z-index:99999;pointer-events:none;
        background:rgba(6,34,46,.92);color:#fff;font:500 19px/1.4 Inter,system-ui,sans-serif;padding:12px 20px;border-radius:12px;box-shadow:0 6px 24px rgba(0,0,0,.25);
        opacity:0;transition:opacity .25s}
      #tour-caption.on{opacity:1}
      #tour-caption b{color:#ff8ab4;font-weight:600}`;
    document.documentElement.append(style);
    const pointer = document.createElement("div");
    pointer.id = "tour-pointer";
    pointer.innerHTML = `<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 14 L10.5 20.5 L13.5 19 L10.5 12.8 L16.5 12.8 Z" fill="#fff" stroke="#06222e" stroke-width="1.6" stroke-linejoin="round"/></svg>`;
    document.documentElement.append(pointer);
    const caption = document.createElement("div");
    caption.id = "tour-caption";
    document.documentElement.append(caption);
    const at = window.__tourAt ?? { x: -40, y: -40 };
    pointer.style.transform = `translate(${at.x}px, ${at.y}px)`;
    addEventListener("mousemove", (e) => {
      window.__tourAt = { x: e.clientX, y: e.clientY };
      pointer.style.transform = `translate(${e.clientX}px, ${e.clientY}px)`;
    }, true);
    addEventListener("mousedown", (e) => {
      const ring = document.createElement("div");
      ring.className = "tour-ring";
      ring.style.left = `${e.clientX}px`;
      ring.style.top = `${e.clientY}px`;
      document.documentElement.append(ring);
      setTimeout(() => ring.remove(), 700);
    }, true);
    window.__tourCaption = (html) => {
      caption.innerHTML = html ?? "";
      caption.classList.toggle("on", Boolean(html));
    };
  };
  if (document.documentElement) install();
  document.addEventListener("DOMContentLoaded", install);
};

export class Person {
  constructor(stage, name, page) {
    this.stage = stage;
    this.name = name;
    this.page = page;
    this.at = { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 };
  }

  /** Show `html` in the caption bar (null hides it), then give the viewer `ms` to read it. */
  async caption(html, ms = 2200) {
    await this.page.evaluate((h) => window.__tourCaption?.(h), html).catch(() => {});
    if (ms) await this.page.waitForTimeout(ms);
  }

  async pause(ms = 1200) {
    await this.page.waitForTimeout(ms);
  }

  /** Glide the pointer to the middle of `target` (a locator, or `{x, y}`). */
  async point(target, { steps = 28, dx = 0, dy = 0 } = {}) {
    let to = target;
    if (typeof target.boundingBox === "function") {
      await target.waitFor({ state: "visible", timeout: 60_000 });
      await target.scrollIntoViewIfNeeded().catch(() => {});
      const box = await target.boundingBox();
      to = { x: box.x + box.width / 2 + dx, y: box.y + box.height / 2 + dy };
    }
    await this.page.mouse.move(to.x, to.y, { steps });
    this.at = to;
    await this.page.waitForTimeout(150);
    return to;
  }

  /** Glide to `target` and click it, as a person would. */
  async click(target, options = {}) {
    await this.point(target, options);
    await this.page.mouse.down();
    await this.page.waitForTimeout(70);
    await this.page.mouse.up();
    await this.page.waitForTimeout(options.after ?? 500);
  }

  /** Type at the caret, a key at a time. Keep it to text Monaco won't re-indent (see e2e/DRIVING-THE-APP.md). */
  async type(text, delay = 45) {
    await this.page.keyboard.type(text, { delay });
  }
}

export class Stage {
  static async open(name) {
    const stage = new Stage(name);
    stage.browser = await launch();
    return stage;
  }

  constructor(name) {
    this.name = name;
    this.people = [];
    this.raw = path.join(VIDEOS, ".raw", name);
  }

  /** A person with a recorded page of their own, signed in through `link`. */
  async person(label, link, { record = true, waitFor } = {}) {
    fs.rmSync(path.join(this.raw, label), { recursive: true, force: true });
    const context = await this.browser.newContext({
      viewport: VIEWPORT,
      ignoreHTTPSErrors: true,
      ...(record ? { recordVideo: { dir: path.join(this.raw, label), size: VIEWPORT } } : {}),
    });
    await context.addInitScript(OVERLAY);
    const born = Date.now();
    const page = await context.newPage();
    const person = new Person(this, label, page);
    person.record = record;
    person.born = born;
    this.people.push(person);
    if (link) {
      await page.goto(link, { waitUntil: "domcontentloaded", timeout: 120_000 });
      if (waitFor) await waitFor(page);
    }
    return person;
  }

  /**
   * Close every page and move its video to `tour/videos/<name>[-<person>].webm`.
   * With more than one person, `tour/videos/<name>.json` says how many
   * seconds after the first each video began.
   */
  async close() {
    const recorded = this.people.filter((p) => p.record);
    const single = recorded.length === 1;
    const out = [];
    const first = Math.min(...recorded.map((p) => p.born));
    const starts = {};
    for (const person of this.people) {
      const video = person.record ? person.page.video() : null;
      await person.page.context().close();
      if (!video) continue;
      const target = path.join(VIDEOS, single ? `${this.name}.webm` : `${this.name}-${person.name}.webm`);
      fs.mkdirSync(VIDEOS, { recursive: true });
      fs.copyFileSync(await video.path(), target);
      out.push(target);
      starts[person.name] = (person.born - first) / 1000;
    }
    // When each page's video began, after the first: how `tour/build` lines them up side by side.
    if (recorded.length > 1) fs.writeFileSync(path.join(VIDEOS, `${this.name}.json`), JSON.stringify({ starts }, null, 2) + "\n");
    await this.browser.close();
    fs.rmSync(this.raw, { recursive: true, force: true });
    for (const file of out) console.log(`recorded ${path.relative(process.cwd(), file)}`);
    return out;
  }
}

/** Wait until the workspace's file tree shows (the first proof a workspace authorized). */
export const treeShown = (page) =>
  page.waitForFunction(
    () => (document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]").length ?? 0) > 0,
    undefined,
    { timeout: 120_000 },
  );

/**
 * Wait until the open file's toolbar says "Synced": its document is here, so
 * it can be typed in, and the server has everything on screen (`SyncState.svelte`).
 */
export const synced = (page) =>
  page.locator('[data-region="sync-state"][data-sync="synced"]:visible').first().waitFor({ timeout: 60_000 });

/** A row of the file tree, by its file's name (the tree is shadow DOM; see e2e/DRIVING-THE-APP.md). */
export const treeItem = (page, name) => page.getByRole("treeitem", { name, exact: true });

/**
 * Ask the tutor, visibly: click the question box, type, press Submit, and wait
 * until the answer is done -- it has begun, and the button says "Submit" again
 * (it says "Stop" while an answer, tool rounds and all, is under way; see
 * e2e/browser/agent.mjs's `ask`). Not the button alone: a question first waits
 * for what is on screen to be saved, and the button says "Submit" until then.
 */
export const askTutor = async (person, question, { timeout = 180_000 } = {}) => {
  const page = person.page;
  const panel = page.locator('section[data-region="assistant"]');
  const box = panel.locator("textarea, [contenteditable='true'], input[type='text']").first();
  await person.click(box);
  await person.type(question, 35);
  const submit = panel.getByRole("button", { name: "Submit" });
  const answers = panel.locator('[data-from="assistant"]');
  const before = await answers.count();
  await person.click(submit, { after: 300 });
  await answers.nth(before).waitFor({ timeout });
  const deadline = Date.now() + timeout;
  let last = -1;
  while (Date.now() < deadline) {
    await page.waitForTimeout(1_000);
    const text = await panel.innerText();
    if ((await submit.isVisible().catch(() => false)) && text.length === last) break;
    last = text.length;
  }
};

/** Run the file on screen and wait for the run to finish. */
export const runFile = async (person) => {
  const page = person.page;
  await synced(page);
  const before = await page.locator('[data-region="execution"]').count();
  await person.click(page.getByRole("button", { name: "Run", exact: true }).first());
  await page.waitForFunction(
    (n) => {
      const runs = document.querySelectorAll('[data-region="execution"]');
      return runs.length > n && runs[runs.length - 1].getAttribute("data-ok") !== "running";
    },
    before,
    { timeout: 240_000 },
  );
};
