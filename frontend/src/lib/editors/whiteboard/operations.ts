/**
 * What the tutor can do with a board: read it, picture it, and change it.
 *
 * The tutor never sees tldraw's records. It sees a short summary (`summarize`)
 * and a picture (`picture`), and it changes the board by path in that summary
 * (`edit`), each change turned into editor calls here -- so everything it does
 * goes through the same editor a person uses: it syncs to everybody, and the
 * person can undo it.
 *
 * AN ITEM READS THE WAY IT IS WRITTEN: `{type: "math", latex}` listed is
 * `{type: "math", latex}` to add, so what the tutor reads tells it what it can
 * say.
 *
 * Everything the tutor makes is marked `meta.by = "tutor"`, and drawn in
 * violet unless it asks for another color.
 */
import {
  AssetRecordType,
  Box,
  createShapeId,
  exportToBlob,
  renderPlaintextFromRichText,
  toRichText,
  type Editor,
  type TLShape,
  type TLShapeId,
  type TLDefaultColorStyle,
} from "tldraw";
import { editState, graphChange, specOf, stateFrom, type GraphSpec } from "./desmos";
import { ASSET, digestIn, objectUrlFor, type AssetHost } from "./assets";
import { planEdit, writtenOver } from "./board-edits";
import type { EditResult } from "../../documents/registry.svelte";
import type { DocEdit } from "../../json/document";
import { pathText, parsePath } from "../../json/paths";
import { describeSteps, readSteps, stepsAfter, stepsJson, type StepLine } from "./steps";
import { describeLine, intervalsJson, itemsAfter, pointsJson, readLine, type LineInterval, type LinePoint } from "./numberline";

/** The `meta` a shape the tutor made carries, so it can be told apart and taken back. */
export const TUTOR = { by: "tutor" } as const;

const COLORS = [
  "black", "grey", "light-violet", "violet", "blue", "light-blue", "yellow",
  "orange", "green", "light-green", "light-red", "red",
] as const;

const colorOf = (color: string | undefined, fallback: TLDefaultColorStyle) =>
  (COLORS as readonly string[]).includes(color ?? "")
    ? (color as TLDefaultColorStyle)
    : fallback;

// -- reading ---------------------------------------------------------------------

const round = (n: number) => Math.round(n);

/** The board as the tutor reads it ({@link summarize}). */
export type Summary = {
  /** What the person currently has on screen, in board coordinates. */
  viewport: { x: number; y: number; w: number; h: number };
  /** One short entry per shape, top to bottom, then left to right: its id, type, place and what it says. */
  items: Record<string, unknown>[];
};

/**
 * The board's text, as the tutor reads it: {@link summarize} as JSON, with as
 * many of its items as fit in `most` characters.
 */
export function textOf(summary: Summary, most: number): string {
  let { items } = summary;
  let text = JSON.stringify(summary);
  while (text.length > most && items.length > 0) {
    items = items.slice(0, Math.floor((items.length * most) / text.length));
    text = JSON.stringify({ ...summary, items });
  }
  return text;
}

/** The board as the tutor reads it: one short entry per shape. */
export function summarize(editor: Editor): Summary {
  const v = editor.getViewportPageBounds();
  const shapes = editor
    .getCurrentPageShapesSorted()
    .filter((shape) => shape.type !== "group");
  const items = shapes.map((shape) => describe(editor, shape));
  items.sort((a, b) => (a.y as number) - (b.y as number) || (a.x as number) - (b.x as number));
  return {
    viewport: { x: round(v.x), y: round(v.y), w: round(v.w), h: round(v.h) },
    items,
  };
}

function describe(editor: Editor, shape: TLShape): Record<string, unknown> {
  const bounds = editor.getShapePageBounds(shape) ?? new Box();
  const summary: Record<string, unknown> = {
    id: shape.id,
    type: shape.type,
    x: round(bounds.x),
    y: round(bounds.y),
    w: round(bounds.w),
    h: round(bounds.h),
  };
  if ((shape.meta as { by?: string })?.by === "tutor") summary.by = "tutor";
  const props = shape.props as Record<string, any>;
  if (props.richText) {
    const text = renderPlaintextFromRichText(editor, props.richText);
    if (text) summary.text = text;
  }
  if (typeof props.text === "string" && props.text) summary.text = props.text;
  if (props.color) summary.color = props.color;
  switch (shape.type) {
    case "draw":
    case "highlight":
      // Handwriting is read from the picture; its points mean nothing as text.
      summary.type = shape.type === "draw" ? "ink" : "highlighter";
      break;
    case "geo":
      if (props.geo === "rectangle") summary.type = "rect";
      else if (props.geo === "ellipse") summary.type = "ellipse";
      else summary.geo = props.geo;
      break;
    case "math":
      summary.latex = props.latex;
      break;
    case "steps":
      // Each line, its reason, and the checker's verdict against the line before -- what a tutor needs to point at the step that broke.
      summary.steps = describeSteps(readSteps(props.steps));
      break;
    case "numberline":
      Object.assign(summary, describeLine(readLine(props)));
      break;
    case "desmos":
      Object.assign(summary, specOf(props.state));
      if (props.title) summary.title = props.title;
      break;
    case "image": {
      const asset = props.assetId ? editor.getAsset(props.assetId) : undefined;
      summary.caption = props.altText || (asset?.meta as any)?.caption || asset?.props?.name || "image";
      break;
    }
    case "arrow": {
      const bindings = editor.getBindingsFromShape(shape, "arrow");
      for (const binding of bindings) {
        const terminal = (binding.props as { terminal: string }).terminal;
        summary[terminal === "start" ? "from" : "to"] = binding.toId;
      }
      break;
    }
  }
  return summary;
}

/**
 * A picture of the whole board, at most `longest` pixels on its longest
 * side. Undefined for an empty board.
 */
export async function picture(editor: Editor, longest = 1568): Promise<Blob | undefined> {
  const ids = [...editor.getCurrentPageShapeIds()];
  if (ids.length === 0) return undefined;
  const bounds = editor.getCurrentPageBounds();
  const side = Math.max(bounds?.w ?? 1, bounds?.h ?? 1);
  const scale = Math.min(2, longest / side);
  return exportToBlob({
    editor,
    ids,
    format: "png",
    opts: { scale, background: true, padding: 16 },
  });
}

// -- placing ---------------------------------------------------------------------

const GAP = 40;

/** Where a new item goes: at `x`, `y`; or beside the shape `near`; or, with neither, in empty space beside what is on screen. */
export type Placement = {
  x?: number;
  y?: number;
  /** Put it next to this shape. */
  near?: string;
  side?: "right" | "below" | "left" | "above";
};

/**
 * Where a new thing of this size goes: where it was asked to go, or next to
 * the shape it was asked to be near, or in empty space beside what is on
 * screen.
 */
function place(editor: Editor, w: number, h: number, at: Placement) {
  if (at.x !== undefined && at.y !== undefined) return { x: at.x, y: at.y };
  const near = at.near ? editor.getShapePageBounds(at.near as TLShapeId) : undefined;
  if (near) {
    switch (at.side ?? "right") {
      case "below":
        return { x: near.x, y: near.maxY + GAP };
      case "left":
        return { x: near.x - GAP - w, y: near.y };
      case "above":
        return { x: near.x, y: near.y - GAP - h };
      default:
        return { x: near.maxX + GAP, y: near.y };
    }
  }
  const view = editor.getViewportPageBounds();
  const onScreen = takenBoxes(editor).filter((box) => box.collides(view));
  if (onScreen.length === 0)
    return { x: view.x + view.w / 2 - w / 2, y: view.y + view.h / 2 - h / 2 };
  // Below everything on screen, lined up with its left edge -- and below what
  // is already there, out of sight: the item this same call added before it.
  const all = Box.Common(onScreen);
  const spot = new Box(all.x, all.maxY + GAP, w, h);
  for (const box of takenBoxes(editor).sort((one, other) => one.y - other.y))
    if (box.collides(spot)) spot.y = box.maxY + GAP;
  return { x: spot.x, y: spot.y };
}

function takenBoxes(editor: Editor) {
  return [...editor.getCurrentPageShapeIds()]
    .map((id) => editor.getShapePageBounds(id))
    .filter((box): box is Box => box !== undefined);
}

/**
 * Bring new things into view if they are not already -- by sliding the view
 * the least distance that shows them, at the same zoom. Only something too
 * big to fit at this zoom makes the view zoom out.
 */
function reveal(editor: Editor, boxes: Box[]) {
  if (boxes.length === 0) return;
  const all = Box.Common(boxes);
  const view = editor.getViewportPageBounds();
  if (view.contains(all)) return;
  const pad = 32 / editor.getZoomLevel();
  if (all.w + 2 * pad > view.w || all.h + 2 * pad > view.h) {
    editor.zoomToBounds(all, { animation: { duration: 300 }, inset: 48 });
    return;
  }
  const dx =
    all.minX - pad < view.minX
      ? all.minX - pad - view.minX
      : all.maxX + pad > view.maxX
        ? all.maxX + pad - view.maxX
        : 0;
  const dy =
    all.minY - pad < view.minY
      ? all.minY - pad - view.minY
      : all.maxY + pad > view.maxY
        ? all.maxY + pad - view.maxY
        : 0;
  const camera = editor.getCamera();
  editor.setCamera(
    { x: camera.x - dx, y: camera.y - dy, z: camera.z },
    { animation: { duration: 300 } },
  );
}

// -- changing --------------------------------------------------------------------

/** One new thing for a board, of one `type`; only the fields its type uses are read. */
export type Item = Placement & {
  type: "text" | "note" | "math" | "desmos" | "image" | "rect" | "ellipse" | "arrow" | "steps" | "numberline";
  /** Worked steps */
  steps?: StepLine[];
  /** A number line */
  min?: number;
  max?: number;
  step?: number;
  variable?: string;
  points?: LinePoint[];
  intervals?: LineInterval[];
  text?: string;
  latex?: string;
  /** Desmos */
  expressions?: GraphSpec["expressions"];
  viewport?: GraphSpec["viewport"];
  title?: string;
  /** An image the workspace holds, by sha256 (a figure the tutor drew). */
  image?: string;
  caption?: string;
  w?: number;
  h?: number;
  color?: string;
  /** Arrows: shape ids (or points) at either end. */
  from?: string | { x: number; y: number };
  to?: string | { x: number; y: number };
  /** Desmos state, verbatim (from a graph shown in the chat). */
  state?: unknown;
};

/** A shape {@link add} made: its id, so the tutor can change it later, and where it went. */
export type AddedShape = { id: string; type: string; x: number; y: number; w: number; h: number };

const imageSize = (url: string) =>
  new Promise<{ w: number; h: number }>((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ w: image.naturalWidth, h: image.naturalHeight });
    image.onerror = () => resolve({ w: 480, h: 360 });
    image.src = url;
  });

/**
 * Put new things on the board, each placed by its {@link Placement}, as one
 * step a person can undo. An image is looked up in the workspace's store by
 * its sha256.
 */
export async function add(
  editor: Editor,
  assets: AssetHost,
  items: Item[],
  meta: Record<string, string> = TUTOR,
): Promise<AddedShape[]> {
  editor.markHistoryStoppingPoint("adds to the board");
  const added: AddedShape[] = [];
  for (const item of items) added.push(await create(editor, assets, item, meta));
  reveal(editor, added.map((one) => new Box(one.x, one.y, one.w, one.h)));
  return added;
}

/** Make one new thing. Throws, saying why, when it cannot be made. */
async function create(editor: Editor, assets: AssetHost, item: Item, meta: Record<string, string>): Promise<AddedShape> {
  const by = meta.by === "tutor";
  const tint = (fallback: TLDefaultColorStyle, color?: string) =>
    colorOf(color, by ? fallback : "black");
  const id = createShapeId();
  let w = item.w ?? 0;
  let h = item.h ?? 0;
  let shape: Record<string, unknown> | undefined;

  switch (item.type) {
    case "text": {
      w = item.w ?? Math.min(480, Math.max(80, (item.text ?? "").length * 11));
      h = 40;
      shape = {
        type: "text",
        props: {
          richText: toRichText(item.text ?? ""),
          color: tint("violet", item.color),
          size: "m",
          autoSize: false,
          w,
        },
      };
      break;
    }
    case "note": {
      w = h = 200;
      shape = {
        type: "note",
        props: { richText: toRichText(item.text ?? ""), color: tint("light-violet", item.color) },
      };
      break;
    }
    case "rect":
    case "ellipse": {
      w = item.w ?? 200;
      h = item.h ?? 120;
      shape = {
        type: "geo",
        props: {
          geo: item.type === "rect" ? "rectangle" : "ellipse",
          w,
          h,
          richText: toRichText(item.text ?? ""),
          color: tint("violet", item.color),
        },
      };
      break;
    }
    case "math": {
      w = 160;
      h = 60;
      shape = {
        type: "math",
        props: {
          latex: item.latex ?? item.text ?? "",
          size: 28,
          color: by && !item.color ? "#6741d9" : "#1e1e1e",
          w,
          h,
        },
      };
      break;
    }
    case "steps": {
      const lines = item.steps ?? [];
      w = item.w ?? 400;
      h = 40 + 34 * Math.max(1, lines.length);
      shape = {
        type: "steps",
        props: {
          w,
          h,
          color: by && !item.color ? "#6741d9" : "#1e1e1e",
          steps: stepsJson(lines.length ? lines.map((one) => ({ text: one.latex ?? "", why: one.why ?? "" })) : [{ text: "" }]),
        },
      };
      break;
    }
    case "numberline": {
      w = item.w ?? 520;
      h = 104 + 18 * Math.max(0, (item.intervals?.length ?? 0) - 1);
      shape = {
        type: "numberline",
        props: {
          w,
          h,
          color: by && !item.color ? "#6741d9" : "#1971c2",
          min: item.min ?? -5,
          max: item.max ?? 5,
          step: item.step ?? 1,
          variable: item.variable ?? "x",
          points: pointsJson(item.points ?? []),
          intervals: intervalsJson(item.intervals ?? []),
        },
      };
      break;
    }
    case "desmos": {
      w = item.w ?? 480;
      h = item.h ?? 340;
      const state =
        item.state ??
        (await stateFrom({ expressions: item.expressions ?? [], viewport: item.viewport }));
      shape = { type: "desmos", props: { w, h, state, title: item.title ?? "" } };
      break;
    }
    case "image": {
      const digest = digestIn(item.image) ?? item.image;
      if (!digest) throw new Error("an image needs the id of a figure");
      const url = await objectUrlFor(assets, digest);
      if (!url) throw new Error(`no figure ${item.image}`);
      const natural = await imageSize(url);
      const scale = Math.min(1, 560 / natural.w);
      w = item.w ?? Math.round(natural.w * scale);
      h = item.h ?? Math.round(natural.h * (w / natural.w));
      const assetId = AssetRecordType.createId(digest.slice(0, 24));
      if (!editor.getAsset(assetId))
        editor.createAssets([
          {
            id: assetId,
            type: "image",
            typeName: "asset",
            props: {
              name: item.caption ?? "figure",
              src: `${ASSET}${digest}`,
              w: natural.w,
              h: natural.h,
              mimeType: "image/png",
              isAnimated: false,
            },
            meta: { caption: item.caption ?? "" },
          },
        ]);
      shape = { type: "image", props: { assetId, w, h, altText: item.caption ?? "" } };
      break;
    }
    case "arrow": {
      const end = (side: Item["from"]) => {
        if (typeof side === "string") {
          const box = editor.getShapePageBounds(side as TLShapeId);
          return box ? { point: box.center, shape: side } : undefined;
        }
        return side ? { point: side, shape: undefined } : undefined;
      };
      const start = end(item.from);
      const finish = end(item.to);
      if (!start || !finish) throw new Error("an arrow goes from one item's id to another's");
      editor.createShape({
        id,
        type: "arrow",
        x: start.point.x,
        y: start.point.y,
        meta,
        props: {
          start: { x: 0, y: 0 },
          end: { x: finish.point.x - start.point.x, y: finish.point.y - start.point.y },
          text: item.text ?? "",
          color: tint("violet", item.color),
        },
      });
      const bind = (terminal: "start" | "end", to: string | undefined) =>
        to &&
        editor.createBinding({
          type: "arrow",
          fromId: id,
          toId: to as TLShapeId,
          props: {
            terminal,
            normalizedAnchor: { x: 0.5, y: 0.5 },
            isExact: false,
            isPrecise: false,
          },
        });
      bind("start", start.shape);
      bind("end", finish.shape);
      return placed(editor, id, "arrow");
    }
  }
  if (!shape) throw new Error(`a board has no ${item.type} item`);
  const at = place(editor, w, h, item);
  editor.createShape({ id, x: at.x, y: at.y, meta, ...shape } as never);
  return placed(editor, id, item.type);
}

/** Where a shape just made is. */
function placed(editor: Editor, id: TLShapeId, type: string): AddedShape {
  const box = editor.getShapePageBounds(id) ?? new Box();
  return { id, type, x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h) };
}

/** What can be changed of an item: only the fields given change, and only those its type has. */
type Fields = {
  text?: string;
  latex?: string;
  /** Worked steps: the whole new list, in order. A line given with its id keeps that line (and merges with typing in it); one without is new; one left out is taken out. */
  steps?: StepLine[];
  /** A number line: the whole new lists, the same way; and its range. */
  points?: LinePoint[];
  intervals?: LineInterval[];
  min?: number;
  max?: number;
  step?: number;
  variable?: string;
  /** A Desmos graph: the whole new list, told apart by id; and the part of the plane it shows. */
  expressions?: GraphSpec["expressions"];
  viewport?: GraphSpec["viewport"];
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  color?: string;
  title?: string;
  caption?: string;
};

/** Change some of a shape's fields: those `planEdit` found its type to have. */
async function update(editor: Editor, id: string, fields: Fields) {
  const shape = editor.getShape(id as TLShapeId)!;
  const had = shape.props as Record<string, unknown>;
  const props: Record<string, unknown> = {};
  if (fields.text !== undefined) {
    if ("richText" in had) props.richText = toRichText(fields.text);
    else props.text = fields.text;
  }
  if (fields.color !== undefined && "color" in had)
    props.color = shape.type === "math" ? fields.color : colorOf(fields.color, had.color as never);
  for (const name of ["w", "h"] as const) if (fields[name] !== undefined && name in had) props[name] = fields[name];
  for (const name of ["latex", "title"] as const) if (fields[name] !== undefined) props[name] = fields[name];
  if (fields.caption !== undefined) props.altText = fields.caption;
  if (fields.steps !== undefined) props.steps = stepsAfter(had.steps, fields.steps);
  for (const name of ["min", "max", "step"] as const) if (typeof fields[name] === "number") props[name] = fields[name];
  if (fields.variable !== undefined && /^[a-zA-Z]$/.test(fields.variable)) props.variable = fields.variable;
  if (fields.points !== undefined)
    props.points = itemsAfter(had.points, fields.points, (one) => ({ x: one.x, open: one.open === true, text: one.label ?? "" }));
  if (fields.intervals !== undefined)
    props.intervals = itemsAfter(had.intervals, fields.intervals, (one) => ({
      from: one.from ?? null,
      to: one.to ?? null,
      fromOpen: one.fromOpen === true,
      toOpen: one.toOpen === true,
    }));
  if (fields.expressions || fields.viewport) props.state = await editState(had.state, graphChange(specOf(had.state), fields));
  editor.updateShape({ id: shape.id, type: shape.type, ...moved(editor, shape, fields), props } as never);
}

/**
 * Where `shape` goes to be at `x`, `y` as the tutor reads them: its bounds'
 * corner on the page. A shape's own x and y are from its frame's corner, and
 * an arrow's or a drawing's are not its bounds'.
 */
function moved(editor: Editor, shape: TLShape, { x, y }: { x?: number; y?: number }) {
  const bounds = editor.getShapePageBounds(shape);
  if (!bounds || (x === undefined && y === undefined)) return {};
  const at = editor.getShapePageTransform(shape).point();
  const to = editor.getPointInParentSpace(shape, { x: at.x + ((x ?? bounds.x) - bounds.x), y: at.y + ((y ?? bounds.y) - bounds.y) });
  return { x: to.x, y: to.y };
}

/** What `edit` comes to on the board as it is. Throws, saying why, when it cannot be made. */
function plan(editor: Editor, edit: DocEdit, items: Summary["items"]) {
  const change = planEdit(edit, items);
  const shape = change.op === "add" ? undefined : editor.getShape(change.id as TLShapeId);
  // The editor would leave a locked shape as it is, and say nothing.
  if (shape && editor.isShapeOrAncestorLocked(shape)) throw new Error("the student locked this item");
  return change;
}

const say = (edit: DocEdit) => `${edit.op} ${pathText(parsePath(edit.path ?? []))}`;

/** A short mark of `text`: small enough to keep with every card. */
const digestOf = async (text: string) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest.slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

/**
 * A board as the tutor reads and changes it (`DocumentHandle`): it remembers
 * what it last told the tutor each item says.
 *
 * AN EDIT WRITES WHOLE FIELDS, a list of steps included, so one worked out
 * from what the tutor read a minute ago would write over what the student
 * did since. `problemWith` refuses it, and says how the item reads now, for
 * the tutor to edit again. A card is pressed later still, on another day
 * perhaps: `stampOf` is what it keeps, to be refused if that has changed.
 */
export function tutorsBoard(editor: Editor, assets: AssetHost, mostText: number) {
  const told = new Map<unknown, Summary["items"][number]>();
  const tell = (items: Summary["items"]) => items.forEach((item) => told.set(item.id, item));

  return {
    text: () => {
      const summary = summarize(editor);
      tell(summary.items);
      return textOf(summary, mostText);
    },

    /** Why some of `edits` could not be made on the board as it is, a line each; undefined when all could. */
    problemWith: (edits: DocEdit[]): string | undefined => {
      if (editor.getIsReadonly()) return "this file is read-only";
      const { items } = summarize(editor);
      const problems = edits.flatMap((one) => {
        try {
          plan(editor, one, items);
        } catch (reason) {
          return [`${say(one)}: ${(reason as Error).message}`];
        }
        const id = parsePath(one.path ?? [])[1];
        const now = items.find((item) => item.id === id);
        const before = told.get(id);
        if (!now || !before || JSON.stringify(writtenOver([one], [before])) === JSON.stringify(writtenOver([one], [now]))) return [];
        return [`${say(one)}: the student has changed this since you read it. Edit it as it is now: ${JSON.stringify(now)}`];
      });
      if (problems.length === 0) return undefined;
      tell(items.filter((item) => edits.some((one) => parsePath(one.path ?? [])[1] === item.id)));
      return problems.join("\n");
    },

    stampOf: (edits: DocEdit[]) => digestOf(JSON.stringify(writtenOver(edits, summarize(editor).items))),

    edit: async (edits: DocEdit[]): Promise<EditResult> => {
      const result = await edit(editor, assets, edits);
      tell(result.changed);
      return result;
    },
  };
}

/**
 * The items the tutor asked to change, changed one after another as one step
 * a person can undo: what each did, and those items as they now are. ALL OR
 * NONE: when one cannot be made the others are taken back, so that asking
 * again does not make them twice.
 */
async function edit(editor: Editor, assets: AssetHost, edits: DocEdit[]): Promise<EditResult & { changed: Summary["items"] }> {
  if (editor.getIsReadonly()) return { ok: false, messages: ["this file is read-only"], changed: [] };
  const before = editor.markHistoryStoppingPoint("tutor changes the board");
  const messages: string[] = [];
  const touchedIds = new Set<string>();
  const added: AddedShape[] = [];
  for (const one of edits) {
    let outcome = "done";
    try {
      const change = plan(editor, one, summarize(editor).items);
      if (change.op === "add") {
        const shape = await create(editor, assets, change.item, TUTOR);
        added.push(shape);
        touchedIds.add(shape.id);
        outcome = `done, as ${shape.id}`;
      } else if (change.op === "remove") editor.deleteShapes([change.id as TLShapeId]);
      else {
        await update(editor, change.id, change.fields as Fields);
        touchedIds.add(change.id);
      }
    } catch (reason) {
      editor.bailToMark(before);
      const why = reason instanceof Error ? reason.message : String(reason);
      return { ok: false, messages: [`${say(one)}: ${why}`, "None of these changes was made."], now: "", changed: [] };
    }
    messages.push(`${say(one)}: ${outcome}`);
  }
  reveal(editor, added.map((one) => new Box(one.x, one.y, one.w, one.h)));
  const changed = summarize(editor).items.filter((item) => touchedIds.has(item.id as string));
  return { ok: true, messages, now: changed.length > 0 ? `The items you changed, as they now are:\n${JSON.stringify(changed)}` : "", changed };
}
