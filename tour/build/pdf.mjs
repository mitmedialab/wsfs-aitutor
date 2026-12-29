/**
 * The guide as a black-and-white PDF, for paper or an e-ink tablet:
 * `tour/dist/a-tour-of-wsfs-aitutor.pdf`, from the page `build.mjs` made.
 * How it looks is that page's own `@media print`; this adds what a browser's
 * Print does not: the contents' page numbers, and stills with no color in them.
 *
 *   tour/demo.sh pdf
 *   TOUR_URL=https://… tour/demo.sh pdf      # and the cover says where the recordings play
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { launch } from "../../e2e/browser/lib.mjs";

const DIST = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../dist");
const PDF = path.join(DIST, "a-tour-of-wsfs-aitutor.pdf");

/** A still in greys. Two people recorded side by side go one above the other, or neither could be read. */
const inGreys = (still) => {
  const size = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", still]).toString();
  const [width, height] = size.split(",").map(Number);
  const stack = width > 2.5 * height ? "split[a][b];[a]crop=iw/2:ih:0:0[left];[b]crop=iw/2:ih:iw/2:0[right];[left][right]vstack," : "";
  return execFileSync("ffmpeg", ["-loglevel", "error", "-i", still, "-vf", `${stack}format=gray`, "-q:v", "2", "-f", "mjpeg", "-"], { maxBuffer: 1 << 26 });
};

const browser = await launch();
const page = await browser.newPage();
await page.route("**/*.jpg", (route) => route.fulfill({ contentType: "image/jpeg", body: inGreys(new URL(route.request().url()).pathname) }));
await page.goto(pathToFileURL(path.join(DIST, "index.html")).href, { waitUntil: "networkidle" });
await page.evaluate((url) => {
  if (url) document.getElementById("plays-at").textContent = ` They play at ${url}.`;
  return document.fonts.ready;
}, process.env.TOUR_URL);

const print = (options = {}) => page.pdf({ preferCSSPageSize: true, printBackground: true, ...options });
const pagesIn = (pdf) => pdf.toString("latin1").match(/\/Type\s*\/Page\b/g).length;

// The cover and the contents come first.
const front = await page.addStyleTag({ content: "@media print{main{display:none!important}}" });
let next = pagesIn(await print()) + 1;
await front.evaluate((style) => style.remove());

// Each chapter starts a page, so one printed alone is as long as it is in the whole.
const alone = await page.addStyleTag({ content: "@media print{header.hero,.contents,footer,main>section:not(.alone){display:none!important}}" });
for (const id of await page.locator("main > section").evaluateAll((all) => all.map((one) => one.id))) {
  await page.evaluate(([id, number]) => {
    for (const one of document.querySelectorAll("main > section")) one.classList.toggle("alone", one.id === id);
    document.querySelector(`[data-page-of="${id}"]`).textContent = number;
  }, [id, next]);
  next += pagesIn(await print());
}
await alone.evaluate((style) => style.remove());

const pdf = await print();
if (pagesIn(pdf) !== next - 1) throw new Error(`the contents count ${next - 1} pages, and there are ${pagesIn(pdf)}`);
fs.writeFileSync(PDF, pdf);
await browser.close();
console.log(`built ${path.relative(process.cwd(), PDF)}: ${pagesIn(pdf)} pages, ${(pdf.length / 1e6).toFixed(1)} MB`);
