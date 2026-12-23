/**
 * The tutor's changes to a whiteboard, without a tutor: each edit by path
 * made on a real board through its open document (`edit` in
 * `frontend/src/lib/editors/whiteboard/operations.ts`), and what the board's
 * file then holds. No model.
 *
 *   1. an item of each type is added, beside another or in clear space, and
 *      reads back the way it was written
 *   2. each is changed in place: text, a line of worked steps, a point, an
 *      expression of a graph
 *   3. what could not be made is refused, saying why, before it is offered
 *   4. one call is one Ctrl-Z
 *   5. an item is removed
 *
 * The graph needs Desmos (`DESMOS_API_KEY` in the backend); without it, that
 * part is skipped and says so.
 *
 *   node e2e/browser/board-edits.mjs
 */
import { check, finish, session, until } from "./collab.mjs";

const { browser, pages, errors, create, stored, open, stamp } = await session("boardedits", { tabs: 1 });
const [a] = pages;
const NAME = `edits-${stamp}.board`;

const edit = (edits) => a.evaluate((edits) => window.__documents.current.edit(edits), edits);
const refusal = (edits) => a.evaluate((edits) => window.__documents.current.problemWith(edits) ?? null, edits);
const items = () => a.evaluate(() => JSON.parse(window.__documents.current.text()).items);
const only = async (type) => (await items()).filter((one) => one.type === type);
const add = (value) => ({ op: "insert", path: "items", value });
const records = async () => {
  try {
    return Object.values(JSON.parse((await stored(NAME)) ?? "").records ?? {}).filter((one) => one.typeName === "shape");
  } catch {
    return [];
  }
};
/** `actual` has everything `wanted` says, however deep. */
const has = (actual, wanted) =>
  Array.isArray(wanted)
    ? Array.isArray(actual) && actual.length === wanted.length && wanted.every((one, n) => has(actual[n], one))
    : wanted !== null && typeof wanted === "object"
      ? Object.entries(wanted).every(([key, value]) => has(actual?.[key], value))
      : actual === wanted;

try {
  await create(NAME, "");
  await open(a, NAME);
  await until(a, () => a.locator('[data-region="board"] .tl-canvas').first().isVisible(), 30_000);
  check(await until(a, () => a.evaluate((name) => window.__documents.current?.path.endsWith(name) ?? false, NAME), 20_000), "a board is one of the open documents");
  await until(a, async () => (await stored(NAME))?.includes("document:document"), 20_000);

  // ── 1 ───────────────────────────────────────────────────────────────────
  console.log("\nan item of each type");
  const first = await edit([add({ type: "steps", steps: [{ latex: "2x + 3 = 7" }, { latex: "2x = 10", why: "subtract 3" }] })]);
  check(first.ok && /^insert items: done, as shape:/.test(first.messages[0]), "the new item's id comes back", first.messages[0]);
  check(first.now.includes('"check":"✗'), "with what the checker says of its lines", first.now.slice(0, 300));
  const [steps] = await only("steps");
  const written = [
    { type: "math", latex: "x^2" },
    { type: "note", text: "check line 2" },
    { type: "text", text: "Hello" },
    { type: "rect", text: "A" },
    { type: "ellipse", text: "B" },
    { type: "numberline", min: -3, max: 8, variable: "t", points: [{ x: 3, open: true, label: "edge" }], intervals: [{ from: null, to: 3, toOpen: true }] },
  ];
  const made = await edit(written.map((one, n) => add(n === 1 ? { ...one, near: steps.id, side: "right" } : one)));
  check(made.ok, "six more in one call", made.messages.join(" | "));
  for (const one of written) check(has((await only(one.type))[0], one), `a ${one.type} item reads as it was written`, JSON.stringify((await only(one.type))[0]));
  const placed = await items();
  const overlap = placed.flatMap((one, n) =>
    placed.slice(n + 1).filter((other) => one.x < other.x + other.w && other.x < one.x + one.w && one.y < other.y + other.h && other.y < one.y + one.h).map((other) => `${one.type} and ${other.type}`),
  );
  check(overlap.length === 0, "none is on top of another", overlap.join());
  const [note] = await only("note");
  check(note.x >= steps.x + steps.w && Math.abs(note.y - steps.y) < 2, "the note is beside the steps it was put near", JSON.stringify([note.x, note.y, steps]));
  const [rect] = await only("rect");
  const [ellipse] = await only("ellipse");
  await edit([add({ type: "arrow", from: rect.id, to: ellipse.id })]);
  check(has((await only("arrow"))[0], { from: rect.id, to: ellipse.id }), "an arrow joins two items");
  check(await until(a, async () => (await records()).length === 8, 20_000), "all eight are in the board's file", String((await records()).length));
  check((await records()).every((one) => one.meta.by === "tutor"), "each marked the tutor's");

  // ── 2 ───────────────────────────────────────────────────────────────────
  console.log("\neach changed in place");
  const [line] = await only("numberline");
  const changed = await edit([
    { op: "set", path: `items[${note.id}].text`, value: "check line 3" },
    { op: "set", path: ["items", steps.id, "steps", 1, "latex"], value: "2x = 4" },
    { op: "insert", path: `items[${steps.id}].steps`, value: { latex: "x = 2" } },
    { op: "set", path: `items[${line.id}].points[0].open`, value: false },
    { op: "set", path: `items[${rect.id}]`, value: { text: "C", x: rect.x + 40 } },
  ]);
  check(changed.ok, "five changes in one call", changed.messages.join(" | "));
  const [stepsNow] = await only("steps");
  check(stepsNow.steps.map((one) => one.latex).join() === "2x + 3 = 7,2x = 4,x = 2", "the line is corrected and the new one is last", JSON.stringify(stepsNow.steps));
  check(stepsNow.steps[1].id === steps.steps[1].id && stepsNow.steps[1].why === "subtract 3", "the corrected line is the same line, its reason kept");
  check(stepsNow.steps.slice(1).every((one) => one.check.startsWith("✓")), "and the checker marks both right");
  check((await only("note"))[0].text === "check line 3", "the note says the new words");
  check(has((await only("numberline"))[0], { points: [{ id: line.points[0].id, x: 3, open: false, label: "edge" }] }), "the point is closed, and still where it was");
  check(has((await only("rect"))[0], { text: "C", x: rect.x + 40, y: rect.y }), "the rectangle moved and says C");

  // ── 3 ───────────────────────────────────────────────────────────────────
  console.log("\nwhat cannot be made is refused before it is offered");
  const before = JSON.stringify(await items());
  check(/by its id, not its number: items\[shape:/.test(await refusal([{ op: "set", path: "items[0].text", value: "x" }])), "an item by its number");
  check(/no such item/.test(await refusal([{ op: "remove", path: "items[shape:gone]" }])), "an item that is not there");
  check(/latex of a note item/.test(await refusal([{ op: "set", path: `items[${note.id}].latex`, value: "x" }])), "a field its type has not");
  check((await refusal([{ op: "set", path: `items[${note.id}].text`, value: "x" }])) === null, "and one that can be made is not");
  check(JSON.stringify(await items()) === before, "asking changes nothing");

  // ── 4 ───────────────────────────────────────────────────────────────────
  console.log("\none call is one Ctrl-Z");
  // The board has the keyboard first: clicking after the change would itself be something to undo.
  const box = await a.locator('[data-region="board"] .tl-canvas').first().boundingBox();
  await a.mouse.click(box.x + box.width - 60, box.y + 80);
  await edit([add({ type: "note", text: "one" }), add({ type: "note", text: "two" }), { op: "set", path: `items[${note.id}].text`, value: "three" }]);
  check((await only("note")).length === 3, "two notes added and one changed");
  await a.keyboard.press("Control+z");
  check(await until(a, async () => JSON.stringify(await items()) === before, 5_000), "one undo takes all of it back", JSON.stringify(await only("note")));

  // ── 5 ───────────────────────────────────────────────────────────────────
  console.log("\nan item removed");
  await edit([{ op: "remove", path: `items[${rect.id}]` }]);
  check((await only("rect")).length === 0, "the rectangle is gone");
  check(await until(a, async () => !(await records()).some((one) => one.id === rect.id), 20_000), "from the file too");

  // ── a graph ─────────────────────────────────────────────────────────────
  console.log("\na graph");
  if (!(await a.locator('[data-testid="tools.desmos"]').count())) console.log("  skipped: this backend serves no Desmos");
  else {
    const graph = await edit([add({ type: "desmos", title: "A line", expressions: [{ id: "f", latex: "y=x", color: "#c74440" }, { id: "g", latex: "y=2" }] })]);
    check(graph.ok, "is added", graph.messages.join());
    const [shown] = await only("desmos");
    check(has(shown, { title: "A line", expressions: [{ id: "f", latex: "y=x" }, { id: "g", latex: "y=2" }] }), "and reads as it was written", JSON.stringify(shown));
    const redrawn = await edit([
      { op: "insert", path: `items[${shown.id}].expressions`, value: { latex: "y=7" } },
      { op: "remove", path: `items[${shown.id}].expressions[1]` },
      { op: "set", path: `items[${shown.id}].viewport`, value: { xmin: 0, xmax: 4, ymin: 0, ymax: 8 } },
    ]);
    check(redrawn.ok, "is changed", redrawn.messages.join(" | "));
    const [now] = await only("desmos");
    check(now.expressions.map((one) => one.latex).join() === "y=x,y=7", "one expression added and one taken out", JSON.stringify(now));
    const drawn = async () => (await records()).find((one) => one.type === "desmos")?.props.state.expressions.list ?? [];
    await until(a, async () => (await drawn()).some((one) => one.latex === "y=7"), 20_000);
    check((await drawn()).find((one) => one.id === "f")?.color === "#c74440", "the one left alone keeps its color in the file", JSON.stringify(await drawn()));
  }

  check(errors.length === 0, "no page errors", errors.join(" | "));
} catch (error) {
  check(false, "no exception", error.message.split("\n")[0]);
} finally {
  await browser.close();
}
process.exit(finish());
