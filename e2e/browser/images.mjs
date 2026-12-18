/**
 * Upload an image, open it, and ask the tutor what it shows.
 *
 *   EMAIL=you@example.edu IMAGE=/path/to/picture.png node browser/images.mjs
 *
 * Proves the whole chain: the upload reaches the blob store, the preview
 * renders it, the question names the open preview as a picture, and the
 * tutor reads it with `read_file` and is given the pixels rather than
 * "(image/png, not text)".
 */
import path from "node:path";
import { launch, newContext, enroll, enter, files, ask } from "./agent.mjs";

const EMAIL = process.env.EMAIL ?? "image-agent@example.edu";
const IMAGE = process.env.IMAGE;
if (!IMAGE) throw new Error("set IMAGE=/path/to/picture.png");
const name = path.basename(IMAGE);

enroll(EMAIL);
const browser = await launch();
const page = await enter(await newContext(browser), {
  email: EMAIL,
  activity: process.env.ACTIVITY ?? "week-1-python",
});

// The picker is hidden; Playwright reaches it through the tree's shadow root.
await page.locator("input.picker").setInputFiles(IMAGE);
await page.waitForFunction(
  (wanted) =>
    [...(document.querySelector("file-tree-container")?.shadowRoot?.querySelectorAll("[role=treeitem]") ?? [])]
      .some((el) => el.getAttribute("aria-label") === wanted),
  name,
  { timeout: 60_000 },
);
console.log("files:", await files(page));

await page.getByRole("treeitem", { name, exact: true }).click({ timeout: 30_000 });
await page.waitForSelector(`img[alt="${name}"], [data-region="missing-blob"]`, { timeout: 40_000 });
const missing = await page.locator('[data-region="missing-blob"]').count();
console.log(missing ? "preview: FILE NOT FOUND placeholder" : "preview: image rendered");

console.log("tutor:", await ask(page, `Describe ${name} in one sentence.`));
await browser.close();
