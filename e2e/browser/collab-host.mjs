/**
 * A workspace that several agents use AT ONCE, each through its own real
 * browser session -- its own cookies, its own tab, its own Yjs client in
 * every file's room -- by asking this host, over HTTP, to click and type.
 *
 * Every action is what a person does: keystrokes into a cell or into Monaco,
 * clicks on the tree, drags on the whiteboard. Nothing writes a file behind
 * the app's back. So what the agents make together is made the way people
 * would make it, and whatever goes wrong goes wrong the way it would for
 * people.
 *
 *   node e2e/browser/collab-host.mjs            # from the repo root, stack up
 *   PORT=7311 SESSIONS=A,B,C node e2e/browser/collab-host.mjs
 *
 * Then, from anywhere:
 *
 *   curl -s localhost:7311/help
 *   curl -s localhost:7311/A/look/notebook
 *   curl -s -X POST localhost:7311/A/do -d '{"action":"type","file":"notebook","cell":0,"text":"x = 1"}'
 *   curl -s -X POST localhost:7311/stop      # verifies, and exits
 */
import http from "node:http";
import { ask, launch, newContext, enter, editorText } from "./agent.mjs";
import { session } from "./collab.mjs";

const PORT = Number(process.env.PORT ?? 7311);
const NAMES = (process.env.SESSIONS ?? "A,B,C").split(",");
const SCRATCH = process.env.SHOTS ?? "/tmp";

const browser = await launch();
// The first session signs the user in and enrolls them; every other is a new browser context of its own.
const first = await session("collab", { tabs: 1, browser });
const stamp = first.stamp;
const FILES = {
  notebook: `analysis-${stamp}.ipynb`,
  plan: `plan-${stamp}.tree.json`,
  board: `diagram-${stamp}.board`,
  deck: `study-${stamp}.cards`,
  beat: `jam-${stamp}.beat`,
  circuit: `lab-${stamp}.circuit`,
  molecule: `model-${stamp}.molecule`,
};
const pages = { [NAMES[0]]: first.pages[0] };
for (const name of NAMES.slice(1)) {
  const context = await newContext(browser);
  const page = await enter(context, { email: first.email, activity: "week-1-python" });
  page.on("pageerror", (error) => first.errors.push(`${name}: ${error.message}`));
  pages[name] = page;
}
const log = [];
const note = (who, what) => {
  const line = `${new Date().toISOString().slice(11, 19)} ${who} ${what}`;
  log.push(line);
  console.log(line);
};

await first.create(FILES.plan, JSON.stringify({ project: "", tasks: [], notes: "" }, null, 2));
await first.create(FILES.notebook);
await first.create(FILES.board);
await first.create(FILES.deck);
await first.create(FILES.beat);
await first.create(FILES.circuit);
await first.create(FILES.molecule);

// ── per-page helpers ─────────────────────────────────────────────────────────

const showing = new Map();
/** Open `file` in `page` -- clicking it in the explorer, as a person does -- unless it is the one in front. */
const ensure = async (page, file) => {
  if (showing.get(page) === file) return;
  const name = FILES[file];
  if (!name) throw new Error(`no file "${file}" -- one of ${Object.keys(FILES).join(", ")}`);
  await first.open(page, name);
  const ready = {
    notebook: '[data-region="cell"]',
    plan: '[data-region="json-tree"]',
    board: '[data-region="board"] .tl-canvas',
    deck: '[data-region="deck"]',
    beat: '[data-region="beat"]',
    circuit: '[data-region="circuit"]',
    molecule: '[data-region="molecule-canvas"]',
  }[file];
  await page.locator(`${ready}:visible`).first().waitFor({ timeout: 30_000 });
  showing.set(page, file);
};

const visible = (page, selector) => page.locator(`${selector}:visible`);
/** The deck open, showing its cards rather than a study session. */
const deckEditing = async (page) => {
  await ensure(page, "deck");
  const edit = visible(page, '[data-region="mode-edit"]').first();
  if ((await visible(page, '[data-region="card"]').count()) === 0) await edit.click();
};
/** What a tab's deck shows: each card's front and back, from the boxes. */
const deckView = async (page) => {
  await deckEditing(page);
  return visible(page, '[data-region="card"]').evaluateAll((cards) =>
    cards.map((card) => ({
      id: card.dataset.card,
      front: card.querySelector('[data-region="card-front"]')?.value ?? "",
      back: card.querySelector('[data-region="card-back"]')?.value ?? "",
      hint: card.querySelector('[data-region="card-hint"]')?.value ?? "",
      box: Number(card.dataset.box),
    })),
  );
};
/** What a tab's beat shows: each track's name and which steps are on. */
const beatView = async (page) => {
  await ensure(page, "beat");
  return visible(page, '[data-region="track"]').evaluateAll((tracks) =>
    tracks.map((track) => ({
      at: Number(track.dataset.track),
      id: track.dataset.id,
      sound: track.dataset.sound,
      name: track.querySelector('[data-region="track-name"]')?.value ?? "",
      on: [...track.querySelectorAll('[data-region="step"][data-on="true"]')].map((cell) =>
        cell.dataset.degree === undefined ? Number(cell.dataset.step) : `${cell.dataset.step}:${cell.dataset.degree}`,
      ),
    })),
  );
};

/** What a tab's circuit shows: each part, where it is, and what it carries. */
const circuitView = async (page) => {
  await ensure(page, "circuit");
  // Within the circuit on screen, but not `:visible` part by part: a straight
  // wire's box is a line, zero pixels across, which Playwright counts as hidden.
  return visible(page, '[data-region="circuit"]').first().locator('[data-region="part"]').evaluateAll((parts) =>
    parts.map((part) => ({
      id: part.dataset.id,
      kind: part.dataset.kind,
      from: part.dataset.from,
      to: part.dataset.to,
      value: Number(part.dataset.value),
      closed: part.dataset.closed === "true",
      label: part.dataset.label,
      amps: part.dataset.amps === "Infinity" ? "short" : Math.round(Number(part.dataset.amps) * 1000) / 1000,
      ...(part.dataset.kind === "bulb" ? { glow: Math.round(Number(part.dataset.lit) * 100) / 100 } : {}),
    })),
  );
};
/** A grid point's center on screen, in this tab. */
const gridPoint = async (page, [x, y]) => {
  const box = await visible(page, `[data-region="grid-point"][data-x="${x}"][data-y="${y}"]`).first().boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
};
const dragBetween = async (page, [x1, y1], [x2, y2]) => {
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  await page.mouse.move(x2, y2, { steps: 6 });
  await page.mouse.up();
};
/**
 * Where a part is on screen: the line drawn to grab it by, whose middle is on
 * the part. The whole part's middle is not, once its reading ("0 A") widens
 * its box to one side.
 *
 * Found within the circuit on screen, as in `circuitView`, and not by its own
 * visibility: a straight line's box is zero pixels across, which Playwright
 * counts as hidden and would wait on forever.
 */
const partBox = (page, id) =>
  visible(page, '[data-region="circuit"]')
    .first()
    .locator(`[data-region="part"][data-id="${id}"] :is(line.hit, circle.folded)`)
    .first()
    .boundingBox({ timeout: 5000 });
/** Select a part by id (clicking its middle): the inspector opens on it. */
const selectPart = async (page, id) => {
  await ensure(page, "circuit");
  const box = await partBox(page, id).catch(() => null);
  if (!box) throw new Error(`no part "${id}" -- ids are in look`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await visible(page, `[data-region="inspector"][data-id="${id}"]`).first().waitFor({ timeout: 5000 });
};
const point = (value) => {
  if (!Array.isArray(value) || value.length !== 2) throw new Error("a point is [column, row]: columns 0-13, rows 0-8");
  return value;
};

/** What a tab's molecule shows: its atoms (with what is wrong with them) and bonds, and what the kit says it is. */
const moleculeView = async (page) => {
  await ensure(page, "molecule");
  return page.evaluate(() => {
    const visibleOnly = (all) => [...all].filter((one) => one.getBoundingClientRect().width > 0);
    return {
      name: visibleOnly(document.querySelectorAll('[data-region="molecule-name"]'))[0]?.value ?? "",
      formula: visibleOnly(document.querySelectorAll('[data-region="formula"]'))[0]?.dataset.formula ?? "",
      recognized: visibleOnly(document.querySelectorAll('[data-region="recognized"]'))[0]?.innerText ?? "",
      atoms: visibleOnly(document.querySelectorAll('[data-region="atom"]')).map((one) => ({
        id: one.dataset.id,
        element: one.dataset.element,
        ...(one.dataset.problem ? { problem: one.dataset.problem } : {}),
      })),
      bonds: visibleOnly(document.querySelectorAll('[data-region="bond"]')).map((one) => ({ id: one.dataset.id, order: Number(one.dataset.order) })),
      problems: visibleOnly(document.querySelectorAll('[data-region="valence-problem"]')).map((one) => one.innerText.trim()),
    };
  });
};
/** Where a point of the molecule's canvas (its own units, 720 x 440) is on the screen. */
const canvasAt = (page, x, y) =>
  page.evaluate(
    ({ x, y }) => {
      const svg = [...document.querySelectorAll('[data-region="molecule-canvas"]')].find((one) => one.getBoundingClientRect().width > 0);
      const at = new DOMPoint(x, y).matrixTransform(svg.getScreenCTM());
      return { x: at.x, y: at.y };
    },
    { x, y },
  );
const atomOnScreen = async (page, id) => {
  const box = await visible(page, `[data-region="atom"][data-id="${id}"] .ball`).first().boundingBox();
  if (!box) throw new Error(`no atom "${id}" on screen -- look at the molecule for ids`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
const pressDrag = async (page, from, to, shift = false) => {
  if (shift) await page.keyboard.down("Shift");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
  if (shift) await page.keyboard.up("Shift");
};
const moleculeTool = (page, name) => visible(page, `[data-region="tool-${name}"]`).first().click();

// Notebook
const cell = (page, n) => visible(page, `[data-region="cell"][data-index="${n}"]`).first();
const notebookView = (page) =>
  visible(page, '[data-region="cell"]').evaluateAll((cells) =>
    cells.map((one) => ({
      index: Number(one.dataset.index),
      id: one.dataset.cell,
      kind: one.dataset.kind,
      count: one.querySelector('[data-region="cell-count"]')?.textContent?.trim(),
      source: one.querySelector("textarea")?.value,
      outputs: one.querySelector('[data-region="cell-outputs"]')?.innerText?.trim() || undefined,
      held: one.querySelector('[data-region="cell-held"]') !== null || undefined,
    })),
  );

// JSON
const jsonText = async (page) => {
  const lines = visible(page, ".document .text-editor .view-lines").first();
  return (
    await lines.evaluate((element) =>
      [...element.querySelectorAll(":scope > .view-line")]
        .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
        .map((line) => line.textContent) // not innerText: see agent.mjs's editorText
        .join("\n"),
    )
  ).replace(/ /g, " ");
};
const jsonNode = (page, path) => visible(page, `[data-region="json-tree"] [data-region="json-node"][data-path="${path}"]`).first();
/** Put the cursor in the JSON text just after `needle`: Find, Enter, Escape, Right. */
const after = async (page, needle) => {
  const text = await jsonText(page);
  if (!text.includes(needle)) throw new Error(`the text does not contain ${JSON.stringify(needle)}`);
  await visible(page, ".document .text-editor .monaco-editor").first().click({ position: { x: 300, y: 10 } });
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+f");
  await page.keyboard.insertText(needle);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ArrowRight");
};

// Board
const canvas = (page) => visible(page, '[data-region="board"] .tl-canvas').first();
const drag = async (page, from, to, steps = 10) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let n = 1; n <= steps; n++) await page.mouse.move(from.x + ((to.x - from.x) * n) / steps, from.y + ((to.y - from.y) * n) / steps);
  await page.mouse.up();
};
const boardView = async () => {
  try {
    const board = JSON.parse((await first.stored(FILES.board)) ?? "");
    return Object.values(board.records)
      .filter((record) => record.typeName === "shape")
      .map((shape) => {
        const leaves = JSON.stringify(shape.props?.richText ?? "").match(/"text":"((?:[^"\\]|\\.)*)"/g) ?? [];
        return {
          id: shape.id,
          type: shape.props?.geo ?? shape.type,
          x: Math.round(shape.x),
          y: Math.round(shape.y),
          w: shape.props?.w && Math.round(shape.props.w),
          h: shape.props?.h && Math.round(shape.props.h),
          color: shape.props?.color,
          label: leaves.map((leaf) => JSON.parse(leaf.slice(7))).join("") || undefined,
        };
      });
  } catch (error) {
    return { unreadable: String(error) };
  }
};
/**
 * Where to press on a shape -- refused, rather than pressed, when something
 * else is on top there: tldraw's own panels cover the canvas's edges, and a
 * press meant for a shape under one changes a style instead, then says ok.
 */
const shapeCenter = async (page, id) => {
  const shape = visible(page, `[data-region="board"] .tl-shape[data-shape-id="${id}"]`).first();
  const box = await shape.boundingBox();
  if (!box) throw new Error(`no shape ${id} on screen`);
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const covered = await page.evaluate(
    ({ x, y }) => {
      const top = document.elementFromPoint(x, y);
      return top?.closest(".tl-canvas") ? undefined : (top?.className?.toString?.() ?? "something");
    },
    point,
  );
  if (covered) throw new Error(`shape ${id} is covered there by tldraw's ${covered.split(" ")[0]} -- drag it clear, or work on another`);
  return point;
};
/** Give the board the keyboard: a click on empty canvas, clear of tldraw's menus. */
const focusBoard = async (page) => {
  const box = await canvas(page).boundingBox();
  await canvas(page).click({ position: { x: box.width - 60, y: box.height - 120 } });
  return box;
};

// ── actions ──────────────────────────────────────────────────────────────────

const ACTIONS = {
  // Notebook
  type: async (page, { cell: n, text, at = "end" }) => {
    await ensure(page, "notebook");
    await cell(page, n).locator('[data-region="cell-source"]').click();
    await page.keyboard.press(at === "start" ? "Control+Home" : "Control+End");
    // A key at a time, as a person types -- Shift+Enter would run, so newlines are plain Enter.
    await page.keyboard.type(text, { delay: 8 });
  },
  replace: async (page, { cell: n, text }) => {
    await ensure(page, "notebook");
    await cell(page, n).locator('[data-region="cell-source"]').click();
    await page.keyboard.press("Control+a");
    await page.keyboard.type(text, { delay: 8 });
  },
  add: async (page, { after: n = -1, kind = "code" }) => {
    await ensure(page, "notebook");
    const adder = visible(page, '[data-region="cell-adder"]').nth(n + 1);
    await adder.locator(kind === "markdown" ? '[data-region="add-markdown"]' : '[data-region="add-code"]').click({ force: true });
  },
  delete: async (page, { cell: n }) => {
    await ensure(page, "notebook");
    await cell(page, n).locator('[data-region="cell-delete"]').click();
  },
  move: async (page, { cell: n, direction }) => {
    await ensure(page, "notebook");
    await cell(page, n).locator(direction === "up" ? '[data-region="cell-up"]' : '[data-region="cell-down"]').click();
  },
  kind: async (page, { cell: n, kind }) => {
    await ensure(page, "notebook");
    await cell(page, n).locator('[data-region="cell-kind"]').selectOption(kind);
  },
  run: async (page, { cell: n }) => {
    await ensure(page, "notebook");
    const target = cell(page, n);
    await target.locator('[data-region="cell-run"]').click();
    // Until it is no longer running -- the first run starts Python, which takes a while.
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(300);
      const count = await target.locator('[data-region="cell-count"]').textContent().catch(() => "");
      if (!count?.includes("*")) break;
    }
    return { outputs: await target.locator('[data-region="cell-outputs"]').innerText().catch(() => "") };
  },
  // Plan (JSON): its text in Monaco, and its tree
  typeText: async (page, { after: needle, text }) => {
    await ensure(page, "plan");
    await after(page, needle);
    /**
     * PASTED, not typed key by key: Monaco closes quotes and brackets as
     * they are typed and indents after a newline, so typed JSON arrives
     * mangled -- the first agents' plans did, and the file stayed broken.
     * (See DRIVING-THE-APP.md, the fourth trap.)
     */
    await page.keyboard.insertText(text);
  },
  set: async (page, { path, value }) => {
    await ensure(page, "plan");
    await jsonNode(page, path).locator('[data-region="json-value"]').first().click();
    await visible(page, '[data-region="json-value-input"]').first().fill(String(value));
    await page.keyboard.press("Enter");
  },
  addItem: async (page, { path }) => {
    await ensure(page, "plan");
    await jsonNode(page, path).locator('[data-region="json-add"]').first().click({ force: true });
  },
  addKey: async (page, { path, key }) => {
    await ensure(page, "plan");
    await jsonNode(page, path).locator('[data-region="json-add"]').first().click({ force: true });
    await visible(page, '[data-region="json-new-key"]').first().fill(key);
    await page.keyboard.press("Enter");
  },
  kindOf: async (page, { path, kind }) => {
    await ensure(page, "plan");
    await jsonNode(page, path).locator('[data-region="json-kind"]').first().selectOption(kind);
  },
  remove: async (page, { path }) => {
    await ensure(page, "plan");
    await jsonNode(page, path).locator('[data-region="json-remove"]').first().click({ force: true });
  },
  // Board
  rect: async (page, { x, y, w = 160, h = 90, label }) => {
    await ensure(page, "board");
    const box = await focusBoard(page);
    await page.keyboard.press("r");
    await drag(page, { x: box.x + x, y: box.y + y }, { x: box.x + x + w, y: box.y + y + h });
    if (label) {
      await page.keyboard.press("Enter");
      // The label's editor mounts after the key that opens it: typed into before then, keys land out of order.
      await page.waitForTimeout(400);
      await page.keyboard.type(label, { delay: 10 });
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  },
  text: async (page, { x, y, text }) => {
    await ensure(page, "board");
    const box = await focusBoard(page);
    await page.keyboard.press("t");
    await page.mouse.click(box.x + x, box.y + y);
    await page.waitForTimeout(400);
    await page.keyboard.type(text, { delay: 10 });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  },
  arrow: async (page, { from, to }) => {
    await ensure(page, "board");
    await focusBoard(page);
    await page.keyboard.press("a");
    await drag(page, await shapeCenter(page, from), await shapeCenter(page, to));
    await page.keyboard.press("Escape");
  },
  label: async (page, { shape, text }) => {
    await ensure(page, "board");
    await focusBoard(page);
    await page.keyboard.press("v");
    await page.mouse.dblclick(...Object.values(await shapeCenter(page, shape)));
    // tldraw selects the whole label when editing starts: wait for its editor, then go to the end.
    await page.waitForTimeout(400);
    await page.keyboard.press("Control+End");
    await page.waitForTimeout(100);
    await page.keyboard.type(text, { delay: 10 });
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
  },
  drag: async (page, { shape, dx, dy }) => {
    await ensure(page, "board");
    await focusBoard(page);
    await page.keyboard.press("v");
    const center = await shapeCenter(page, shape);
    await drag(page, center, { x: center.x + dx, y: center.y + dy }, 14);
    await page.keyboard.press("Escape");
  },
  erase: async (page, { shape }) => {
    await ensure(page, "board");
    await focusBoard(page);
    await page.keyboard.press("v");
    await page.mouse.click(...Object.values(await shapeCenter(page, shape)));
    await page.keyboard.press("Delete");
  },
  // Deck
  cardType: async (page, { card: n, field = "back", text, at = "end" }) => {
    await deckEditing(page);
    const box = visible(page, `[data-region="card"][data-index="${n}"] [data-region="card-${field}"]`).first();
    await box.click();
    await page.keyboard.press(at === "start" ? "Control+Home" : "Control+End");
    await page.keyboard.type(text, { delay: 8 });
  },
  deckTitle: async (page, { text }) => {
    await deckEditing(page);
    await visible(page, '[data-region="deck-title"]').first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(text, { delay: 8 });
  },
  cardAdd: async (page, { after: n = -1 }) => {
    await deckEditing(page);
    await visible(page, '[data-region="add-card"]').nth(n + 1).click({ force: true });
  },
  cardDelete: async (page, { card: n }) => {
    await deckEditing(page);
    await visible(page, `[data-region="card"][data-index="${n}"] [data-region="card-delete"]`).first().click();
  },
  cardMove: async (page, { card: n, direction }) => {
    await deckEditing(page);
    await visible(page, `[data-region="card"][data-index="${n}"] [data-region="card-${direction === "up" ? "up" : "down"}"]`).first().click();
  },
  study: async (page, { attempt, grade = "got" }) => {
    await ensure(page, "deck");
    await visible(page, '[data-region="mode-study"]').first().click();
    const front = await visible(page, '[data-region="study-front"]').first().innerText({ timeout: 10_000 });
    if (attempt) {
      await visible(page, '[data-region="study-attempt"]').first().click();
      await page.keyboard.type(attempt, { delay: 8 });
    }
    await visible(page, '[data-region="study-flip"]').first().click();
    const back = await visible(page, '[data-region="study-back"]').first().innerText();
    await visible(page, `[data-region="study-${grade === "missed" ? "missed" : "got"}"]`).first().click();
    return { front, back, graded: grade };
  },
  // Beat
  step: async (page, { track, step: n, degree }) => {
    await ensure(page, "beat");
    const cell =
      degree === undefined
        ? `[data-region="step"][data-track="${track}"][data-step="${n}"]:not([data-degree])`
        : `[data-region="step"][data-track="${track}"][data-step="${n}"][data-degree="${degree}"]`;
    await visible(page, cell).first().click();
  },
  trackName: async (page, { track, text }) => {
    await ensure(page, "beat");
    await visible(page, `[data-region="track"][data-track="${track}"] [data-region="track-name"]`).first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(text, { delay: 8 });
  },
  trackSound: async (page, { track, sound }) => {
    await ensure(page, "beat");
    await visible(page, `[data-region="track"][data-track="${track}"] [data-region="track-sound"]`).first().selectOption(sound);
  },
  trackAdd: async (page, { sound = "pluck" }) => {
    await ensure(page, "beat");
    await visible(page, '[data-region="add-track-sound"]').first().selectOption(sound);
    await visible(page, '[data-region="add-track"]').first().click();
  },
  trackDelete: async (page, { track }) => {
    await ensure(page, "beat");
    await visible(page, `[data-region="track"][data-track="${track}"] [data-region="track-delete"]`).first().click();
  },
  trackMove: async (page, { track, direction }) => {
    await ensure(page, "beat");
    await visible(page, `[data-region="track"][data-track="${track}"] [data-region="track-${direction === "up" ? "up" : "down"}"]`).first().click();
  },
  tempo: async (page, { value }) => {
    await ensure(page, "beat");
    const slider = visible(page, '[data-region="tempo"]').first();
    await slider.evaluate((input, value) => {
      input.value = String(value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, value);
  },
  play: async (page) => {
    await ensure(page, "beat");
    await visible(page, '[data-region="play"]').first().click();
  },
  // Circuit
  place: async (page, { kind = "wire", from, to }) => {
    await ensure(page, "circuit");
    await visible(page, `[data-region="place-kind"][data-kind="${kind}"]`).first().click();
    await dragBetween(page, await gridPoint(page, point(from)), await gridPoint(page, point(to)));
  },
  partEnd: async (page, { part, end = "to", to }) => {
    await selectPart(page, part);
    const box = await visible(page, `[data-region="part-end"][data-end="${end}"]`).first().boundingBox();
    await dragBetween(page, [box.x + box.width / 2, box.y + box.height / 2], await gridPoint(page, point(to)));
  },
  partShift: async (page, { part, dx = 0, dy = 0 }) => {
    await selectPart(page, part);
    const shown = (await circuitView(page)).find((one) => one.id === part);
    const [x, y] = shown.from.split(",").map(Number);
    const [tx, ty] = shown.to.split(",").map(Number);
    /**
     * Grabbed BETWEEN TWO DOTS, never on one: a press on a dot draws a new
     * part from it (see `press` in CircuitView.svelte), and the middle of a
     * part an even number of dots long is a dot.
     */
    const steps = Math.max(Math.abs(tx - x), Math.abs(ty - y)) || 1;
    const along = (Math.floor(steps / 2) + 0.5) / steps;
    const [ax, ay] = await gridPoint(page, [x, y]);
    const [ex, ey] = await gridPoint(page, [tx, ty]);
    const [px, py] = [ax + (ex - ax) * along, ay + (ey - ay) * along];
    const [bx, by] = await gridPoint(page, [Math.min(13, Math.max(0, x + dx)), Math.min(8, Math.max(0, y + dy))]);
    await dragBetween(page, [px, py], [px + bx - ax, py + by - ay]);
  },
  partLabel: async (page, { part, text }) => {
    await selectPart(page, part);
    await visible(page, '[data-region="part-label"]').first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(text, { delay: 8 });
  },
  partValue: async (page, { part, value }) => {
    await selectPart(page, part);
    const input = visible(page, '[data-region="part-value"]').first();
    if ((await input.count()) === 0) throw new Error("only a battery, resistor or bulb has a value");
    await input.fill(String(value));
    await input.press("Enter");
  },
  partFlip: async (page, { part }) => {
    await selectPart(page, part);
    await visible(page, '[data-region="switch-flip"]').first().click();
  },
  partDelete: async (page, { part }) => {
    await selectPart(page, part);
    await visible(page, '[data-region="part-delete"]').first().click();
  },
  circuitNotes: async (page, { text }) => {
    await ensure(page, "circuit");
    await visible(page, '[data-region="circuit-notes"]').first().click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(text, { delay: 8 });
  },
  // Molecule
  atom: async (page, { element = "C", x, y, bondTo }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "build");
    await visible(page, `[data-region="palette-element"][data-element="${element}"]`).first().click();
    const to = await canvasAt(page, x, y);
    if (bondTo) await pressDrag(page, await atomOnScreen(page, bondTo), to);
    else await page.mouse.click(to.x, to.y);
  },
  bond: async (page, { from, to }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "build");
    await pressDrag(page, await atomOnScreen(page, from), await atomOnScreen(page, to));
  },
  bondClick: async (page, { bond }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "build");
    await visible(page, `[data-region="bond"][data-id="${bond}"] .hit`).first().click({ force: true });
  },
  atomMove: async (page, { atom, x, y }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "move");
    await pressDrag(page, await atomOnScreen(page, atom), await canvasAt(page, x, y));
    await moleculeTool(page, "build");
  },
  atomErase: async (page, { atom }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "erase");
    await visible(page, `[data-region="atom"][data-id="${atom}"] .ball`).first().click({ force: true });
    await moleculeTool(page, "build");
  },
  bondErase: async (page, { bond }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "erase");
    await visible(page, `[data-region="bond"][data-id="${bond}"] .hit`).first().click({ force: true });
    await moleculeTool(page, "build");
  },
  atomElement: async (page, { atom, element }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "move");
    await visible(page, `[data-region="atom"][data-id="${atom}"] .ball`).first().click({ force: true });
    await moleculeTool(page, "build");
    await visible(page, `[data-region="change-element"][data-element="${element}"]`).first().click();
  },
  atomCharge: async (page, { atom, by }) => {
    await ensure(page, "molecule");
    await moleculeTool(page, "move");
    await visible(page, `[data-region="atom"][data-id="${atom}"] .ball`).first().click({ force: true });
    await moleculeTool(page, "build");
    await visible(page, `[data-region="charge-${by < 0 ? "down" : "up"}"]`).first().click();
  },
  fillHydrogens: async (page) => {
    await ensure(page, "molecule");
    await visible(page, '[data-region="fill-hydrogens"]').first().click();
  },
  moleculeName: async (page, { text }) => {
    await ensure(page, "molecule");
    await visible(page, '[data-region="molecule-name"]').first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(text, { delay: 8 });
  },
  moleculeNotes: async (page, { text }) => {
    await ensure(page, "molecule");
    await visible(page, '[data-region="molecule-notes"]').first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(text, { delay: 8 });
  },
  // The tutor, for real: asked in this session's chat with `file` in front, it sees that document and may edit it.
  ask: async (page, { file, question }) => {
    if (!file || !question) throw new Error('ask needs "file" and "question"');
    await ensure(page, file);
    // Touch the document, so it is the one the tutor is asked about.
    const where = { notebook: '[data-region="notebook"]', plan: '[data-region="json-tree"]', board: '[data-region="board"]', deck: '[data-region="deck"]', beat: '[data-region="beat"]', circuit: '[data-region="circuit-title"]', molecule: '[data-region="molecule-canvas"]' }[file];
    await visible(page, where).first().click({ position: { x: 8, y: 8 } }).catch(() => undefined);
    return { reply: await ask(page, question) };
  },
  screenshot: async (page, { file }, who) => {
    if (file) await ensure(page, file);
    const path = `${SCRATCH}/collab-${who}-${Date.now().toString(36)}.png`;
    await page.screenshot({ path });
    return { path };
  },
};

const look = async (page, file) => {
  await ensure(page, file);
  if (file === "notebook") return { cells: await notebookView(page) };
  if (file === "plan") {
    const text = await jsonText(page);
    let parses = true;
    try {
      JSON.parse(text);
    } catch {
      parses = false;
    }
    const problem = await visible(page, '[data-region="json-problems"]').first().innerText().catch(() => undefined);
    return { text, parses, problem };
  }
  if (file === "board") return { shapes: await boardView(), note: "as stored on the server; ids are what drag/label/arrow/erase take" };
  if (file === "deck") return { cards: await deckView(page), note: "cards are numbered from 0 in this order" };
  if (file === "beat") {
    let stored;
    try {
      const beat = JSON.parse((await first.stored(FILES.beat)) ?? "");
      stored = { title: beat.title, tempo: beat.tempo, scale: beat.scale, root: beat.root, length: beat.length };
    } catch {
      stored = { problem: "the stored file does not parse right now" };
    }
    return { ...stored, tracks: await beatView(page), note: "track numbers are `at`; `on` lists steps that are on (melodic: step:degree)" };
  }
  if (file === "circuit") {
    const issues = await visible(page, '[data-region="circuit-issues"] .issue').allInnerTexts().catch(() => []);
    return {
      parts: await circuitView(page),
      issues,
      note: "points are column,row (columns 0-13, rows 0-8); parts sharing a point are connected; amps flow from `from` to `to`; a battery's from is its - end",
    };
  }
  if (file === "molecule") return { ...(await moleculeView(page)), note: "atoms and bonds by id; x, y for actions are the canvas's own units (720 x 440)" };
  throw new Error(`no file "${file}"`);
};

const HELP = `A shared workspace, driven through real browser sessions: ${NAMES.join(", ")}.
Files: ${Object.entries(FILES)
  .map(([key, name]) => `${key} (${name})`)
  .join(", ")}.

GET  /<session>/look/<file>      what that session's tab shows (notebook | plan | board | deck | beat | circuit | molecule)
POST /<session>/do               {"action": ..., ...} -- one real UI action in that session's tab
GET  /log                        everything everybody did, in order

Notebook actions (cells are numbered from 0, as "look" shows them):
  {"action":"type","cell":0,"text":"x = 1\\nprint(x)","at":"end"|"start"}   keystrokes into a cell
  {"action":"replace","cell":0,"text":"..."}                                select the cell's text and type over it
  {"action":"add","after":0,"kind":"code"|"markdown"}                      a new cell after cell 0 (-1: at the top)
  {"action":"delete","cell":1}    {"action":"move","cell":1,"direction":"up"|"down"}
  {"action":"kind","cell":1,"kind":"markdown"|"code"}
  {"action":"run","cell":0}                                                runs it in the notebook's kernel; returns its output
Plan actions (JSON; paths are dotted, e.g. tasks.0.status):
  {"action":"typeText","after":"\\"notes\\": \\"","text":"..."}           keystrokes into the file's text, just after the first match
  {"action":"set","path":"tasks.0.status","value":"done"}                 set a value in the tree
  {"action":"addItem","path":"tasks"}                                     append an item to a list (then set its fields)
  {"action":"kindOf","path":"tasks.0","kind":"object"}                    change a value's kind (string|number|boolean|null|object|array)
  {"action":"addKey","path":"tasks.0","key":"owner"}                      add a key to an object (its value starts as "")
  {"action":"remove","path":"tasks.2"}
Board actions (x, y in pixels from the canvas's top left; shapes by id from look):
  {"action":"rect","x":100,"y":100,"w":160,"h":90,"label":"Load data"}
  {"action":"text","x":100,"y":40,"text":"Title"}
  {"action":"arrow","from":"shape:abc","to":"shape:def"}
  {"action":"label","shape":"shape:abc","text":" more"}                  types at the end of its label
  {"action":"drag","shape":"shape:abc","dx":40,"dy":0}
  {"action":"erase","shape":"shape:abc"}
Deck actions (a flashcard deck; cards numbered from 0 as "look" shows them):
  {"action":"cardType","card":0,"field":"front"|"back"|"hint","text":"...","at":"end"|"start"}
  {"action":"deckTitle","text":"..."}       {"action":"cardAdd","after":0}   (-1: at the top)
  {"action":"cardDelete","card":1}          {"action":"cardMove","card":1,"direction":"up"|"down"}
  {"action":"study","attempt":"what I think","grade":"got"|"missed"}     study the next card: returns its front and back
Beat actions (a step sequencer; tracks by "at" from look; steps 0-15):
  {"action":"step","track":0,"step":4}                                    toggle a drum step
  {"action":"step","track":4,"step":2,"degree":3}                         melodic: set that step's note (again: clear)
  {"action":"trackName","track":0,"text":" two"}   {"action":"trackSound","track":0,"sound":"clap"}
  {"action":"trackAdd","sound":"pluck"}   {"action":"trackDelete","track":5}   {"action":"trackMove","track":2,"direction":"up"}
  {"action":"tempo","value":110}          {"action":"play"}                (toggles playing in that tab)
Circuit actions (a DC breadboard; points [column,row], columns 0-13, rows 0-8; parts by id from look):
  {"action":"place","kind":"wire"|"battery"|"resistor"|"bulb"|"switch"|"ammeter"|"voltmeter","from":[2,2],"to":[5,2]}
  {"action":"partEnd","part":"abc123","end":"from"|"to","to":[5,4]}      drag one end to another point
  {"action":"partShift","part":"abc123","dx":1,"dy":0}                    drag the whole part
  {"action":"partLabel","part":"abc123","text":" left"}                   types at the end of its label
  {"action":"partValue","part":"abc123","value":12}                       volts or ohms
  {"action":"partFlip","part":"abc123"}    {"action":"partDelete","part":"abc123"}
  {"action":"circuitNotes","text":"I predict..."}
Molecule actions (a model kit; atoms and bonds by id from look; x, y in the canvas's units, 720 x 440):
  {"action":"atom","element":"C","x":300,"y":200}                       place an atom
  {"action":"atom","element":"H","x":340,"y":160,"bondTo":"o1"}         drag out of atom o1 to there: a new atom, bonded
  {"action":"bond","from":"o1","to":"h1"}                               drag from one atom to another (bonded already: one order up)
  {"action":"bondClick","bond":"b1"}                                     single -> double -> triple -> single
  {"action":"atomMove","atom":"o1","x":400,"y":220}   {"action":"atomErase","atom":"h2"}   {"action":"bondErase","bond":"b2"}
  {"action":"atomElement","atom":"o1","element":"S"}  {"action":"atomCharge","atom":"o1","by":1}
  {"action":"fillHydrogens"}   {"action":"moleculeName","text":" (2)"}   {"action":"moleculeNotes","text":"..."}
Any session:
  {"action":"ask","file":"deck","question":"..."}                         ask the real tutor with that file in front; returns its reply
  {"action":"screenshot","file":"notebook"}                               a PNG of the tab; returns its path
`;

// ── verification ─────────────────────────────────────────────────────────────

const verify = async () => {
  const result = {};
  const quiet = async () => new Promise((done) => setTimeout(done, 4000));
  // A file nobody has opened yet is written as it is opened, and stored a moment later.
  for (const page of Object.values(pages)) for (const view of [deckView, beatView, circuitView, moleculeView]) await view(page);
  await quiet();
  // Notebook: every tab shows what the server has, and it is a notebook.
  const views = {};
  for (const [name, page] of Object.entries(pages)) views[name] = (await look(page, "notebook")).cells.map((one) => one.source);
  let notebook;
  try {
    notebook = JSON.parse((await first.stored(FILES.notebook)) ?? "");
  } catch (error) {
    notebook = { unreadable: String(error) };
  }
  const sourcesOnServer = (notebook.cells ?? []).map((one) => (Array.isArray(one.source) ? one.source.join("") : one.source));
  const ids = (notebook.cells ?? []).map((one) => one.id);
  result.notebook = {
    sameInEveryTab: new Set(Object.values(views).map((one) => JSON.stringify(one))).size === 1,
    serverMatches: JSON.stringify(sourcesOnServer) === JSON.stringify(Object.values(views)[0]),
    valid:
      notebook.nbformat === 4 &&
      new Set(ids).size === ids.length &&
      (notebook.cells ?? []).every((one) => (one.cell_type === "code") === Array.isArray(one.outputs)),
    cells: ids.length,
  };
  // Plan: every tab's text is the server's, and it parses.
  const texts = {};
  for (const [name, page] of Object.entries(pages)) texts[name] = (await look(page, "plan")).text;
  const planOnServer = await first.stored(FILES.plan);
  let parses = true;
  try {
    JSON.parse(planOnServer);
  } catch {
    parses = false;
  }
  result.plan = {
    sameInEveryTab: new Set(Object.values(texts)).size === 1,
    serverMatches: Object.values(texts)[0] === planOnServer,
    parses,
  };
  // Board: the server's file is a board, and every tab draws its shapes.
  const drawn = {};
  for (const [name, page] of Object.entries(pages)) {
    await ensure(page, "board");
    // Every shape tldraw has, on screen or not: a zoomed or panned tab hides the ones out of view.
    drawn[name] = await page.locator('[data-region="board"] .tl-shape').evaluateAll((all) =>
      all.map((one) => one.dataset.shapeId).sort(),
    );
  }
  // Read after every tab has it open: a board nobody has opened is still the
  // empty file it was made as, which is not a board yet.
  const shapes = await boardView();
  result.board = {
    readable: Array.isArray(shapes),
    shapes: Array.isArray(shapes) ? shapes.length : 0,
    everyTabDrawsThem:
      Array.isArray(shapes) &&
      Object.values(drawn).every((ids) => JSON.stringify(ids) === JSON.stringify(shapes.map((one) => one.id).sort())),
  };
  // Deck, beat and circuit: every tab shows what the server holds, and it parses.
  for (const [file, view, fromServer] of [
    ["deck", deckView, (value) => value.cards.map((one) => ({ id: one.id, front: one.front, back: one.back, hint: one.hint, box: one.box }))],
    ["beat", beatView, (value) => value.tracks.map((one) => ({ id: one.id, name: one.name }))],
    ["circuit", circuitView, (value) => value.parts.map((one) => ({ id: one.id, kind: one.kind, from: one.from.join(","), to: one.to.join(","), label: one.label }))],
  ]) {
    const shown = {};
    for (const [name, page] of Object.entries(pages)) shown[name] = await view(page);
    let value;
    try {
      value = JSON.parse((await first.stored(FILES[file])) ?? "");
    } catch {
      value = undefined;
    }
    const first0 = Object.values(shown)[0];
    const comparable = (list) =>
      JSON.stringify(
        list.map((one) =>
          file === "deck" ? one : file === "circuit" ? { id: one.id, kind: one.kind, from: one.from, to: one.to, label: one.label } : { id: one.id, name: one.name },
        ),
      );
    result[file] = {
      parses: value !== undefined,
      sameInEveryTab: new Set(Object.values(shown).map((one) => JSON.stringify(one))).size === 1,
      serverMatches: value !== undefined && comparable(first0) === JSON.stringify(fromServer(value)),
      items: first0.length,
    };
  }
  // Molecule: every tab shows what the server holds, and no bond in it points at nothing.
  {
    const shown = {};
    for (const [name, page] of Object.entries(pages)) {
      const view = await moleculeView(page);
      shown[name] = { atoms: view.atoms.map((one) => `${one.id}:${one.element}`), bonds: view.bonds.map((one) => `${one.id}:${one.order}`) };
    }
    let value;
    try {
      value = JSON.parse((await first.stored(FILES.molecule)) ?? "");
    } catch {
      value = undefined;
    }
    const ids = new Set((value?.atoms ?? []).map((one) => one.id));
    const pairs = new Set();
    const untidy = (value?.bonds ?? []).filter((bond) => {
      const pair = [bond.a, bond.b].sort().join("-");
      const bad = !ids.has(bond.a) || !ids.has(bond.b) || pairs.has(pair);
      pairs.add(pair);
      return bad;
    });
    const first0 = Object.values(shown)[0];
    result.molecule = {
      parses: value !== undefined,
      sameInEveryTab: new Set(Object.values(shown).map((one) => JSON.stringify(one))).size === 1,
      serverMatches:
        value !== undefined &&
        JSON.stringify(first0) === JSON.stringify({ atoms: value.atoms.map((one) => `${one.id}:${one.element}`), bonds: value.bonds.map((one) => `${one.id}:${one.order}`) }),
      bondsToNothing: untidy.length,
      atoms: first0.atoms.length,
    };
  }
  result.pageErrors = first.errors;
  result.files = {
    notebook: await first.stored(FILES.notebook),
    plan: planOnServer,
    board: await first.stored(FILES.board),
    deck: await first.stored(FILES.deck),
    beat: await first.stored(FILES.beat),
    circuit: await first.stored(FILES.circuit),
    molecule: await first.stored(FILES.molecule),
  };
  return result;
};

// ── the server ───────────────────────────────────────────────────────────────

/** One action at a time per page: an agent's keystrokes must not interleave with its own next request. */
const queues = new Map();
const serial = (page, task) => {
  const next = (queues.get(page) ?? Promise.resolve()).then(task, task);
  queues.set(page, next.catch(() => undefined));
  return next;
};

const server = http.createServer(async (request, response) => {
  const reply = (status, body) => {
    response.writeHead(status, { "content-type": typeof body === "string" ? "text/plain" : "application/json" });
    response.end(typeof body === "string" ? body : JSON.stringify(body, null, 1));
  };
  try {
    const url = new URL(request.url, "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] === "help" || parts.length === 0) return reply(200, HELP);
    if (parts[0] === "log") return reply(200, log.join("\n"));
    if (parts[0] === "stop") {
      const result = await verify();
      reply(200, result);
      console.log(JSON.stringify(result, null, 1));
      server.close();
      await browser.close();
      process.exit(0);
    }
    if (parts[0] === "verify") return reply(200, await verify());
    const page = pages[parts[0]];
    if (!page) return reply(404, `no session ${parts[0]} -- ${NAMES.join(", ")}`);
    if (parts[1] === "look") return reply(200, await serial(page, () => look(page, parts[2])));
    if (parts[1] === "do" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const args = JSON.parse(body || "{}");
      const action = ACTIONS[args.action];
      if (!action) return reply(400, `no action "${args.action}" -- see /help`);
      note(parts[0], body);
      const done = await serial(page, () => action(page, args, parts[0]));
      return reply(200, { ok: true, ...(done ?? {}) });
    }
    reply(404, "see /help");
  } catch (error) {
    reply(500, { ok: false, error: String(error?.message ?? error).split("\n")[0] });
  }
});
server.listen(PORT, () => console.log(`collab host on http://localhost:${PORT} -- sessions ${NAMES.join(", ")}\n${HELP}`));
