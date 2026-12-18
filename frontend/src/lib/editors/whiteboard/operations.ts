/**
 * What the tutor can do with a board: read it, picture it, and change it.
 *
 * The tutor never sees tldraw's records. It sees a short summary (`summarize`)
 * and a picture (`picture`), and it changes the board through a handful of
 * plain operations (`add`, `update`, `remove`, `editGraph`) that are turned
 * into editor calls here -- so everything it does goes through the same
 * editor a person uses: it syncs to everybody, and the person can undo it.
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
import { editState, specOf, stateFrom, type GraphChange, type GraphSpec } from "./desmos";
import { ASSET, digestIn, objectUrlFor, type AssetHost } from "./assets";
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
  /** One short entry per shape, top to bottom, then left to right: its id, kind, place and what it says. */
  items: Record<string, unknown>[];
};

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
      summary.geo = props.geo;
      break;
    case "math":
      summary.latex = props.latex;
      break;
    case "steps":
      // Each line, its reason, and the checker's verdict against the line before -- what a tutor needs to point at the step that broke.
      summary.steps = describeSteps(readSteps(props.steps));
      break;
    case "numberline":
      summary.numberline = describeLine(readLine(props));
      break;
    case "desmos":
      summary.graph = specOf(props.state);
      if (props.title) summary.title = props.title;
      break;
    case "image": {
      const asset = props.assetId ? editor.getAsset(props.assetId) : undefined;
      summary.image = props.altText || (asset?.meta as any)?.caption || asset?.props?.name || "image";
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
function place(editor: Editor, w: number, h: number, at: Placement, occupiedBoxes: Box[]) {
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
  const onScreen = occupiedBoxes.filter((box) => box.collides(view));
  if (onScreen.length === 0)
    return { x: view.x + view.w / 2 - w / 2, y: view.y + view.h / 2 - h / 2 };
  // Below everything on screen, lined up with its left edge.
  const all = Box.Common(onScreen);
  return { x: all.x, y: all.maxY + GAP };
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


/** One thing the tutor puts on a board, of one `kind`; only the fields its kind uses are read. */
export type Item = Placement & {
  kind: "text" | "note" | "math" | "desmos" | "image" | "rect" | "ellipse" | "arrow" | "steps" | "numberline";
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
export type AddedShape = { id: string; kind: string; x: number; y: number; w: number; h: number };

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
  editor.markHistoryStoppingPoint("tutor adds to the board");
  const occupiedBoxes = takenBoxes(editor);
  const newItems: AddedShape[] = [];
  const by = meta.by === "tutor";
  const tint = (fallback: TLDefaultColorStyle, color?: string) =>
    colorOf(color, by ? fallback : "black");

  for (const item of items) {
    const id = createShapeId();
    let w = item.w ?? 0;
    let h = item.h ?? 0;
    let shape: Record<string, unknown> | undefined;

    switch (item.kind) {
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
            geo: item.kind === "rect" ? "rectangle" : "ellipse",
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
        if (!digest) continue;
        const url = await objectUrlFor(assets, digest);
        if (!url) continue;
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
        if (!start || !finish) continue;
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
        const box = editor.getShapePageBounds(id);
        if (box) newItems.push({ id, kind: "arrow", x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h) });
        continue;
      }
    }
    if (!shape) continue;
    const at = place(editor, w, h, item, occupiedBoxes);
    editor.createShape({ id, x: at.x, y: at.y, meta, ...shape } as never);
    const box = editor.getShapePageBounds(id) ?? new Box(at.x, at.y, w, h);
    occupiedBoxes.push(box);
    newItems.push({ id, kind: item.kind, x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h) });
  }
  reveal(
    editor,
    newItems.map((m) => new Box(m.x, m.y, m.w, m.h)),
  );
  return newItems;
}

/** A change to one shape, by id: only the fields given change. */
export type Update = {
  id: string;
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
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  color?: string;
  title?: string;
};

/** Change shapes, as one step a person can undo. The ids that were not on the board. */
export function update(editor: Editor, changes: Update[]): string[] {
  editor.markHistoryStoppingPoint("tutor changes the board");
  const missing: string[] = [];
  for (const change of changes) {
    const shape = editor.getShape(change.id as TLShapeId);
    if (!shape) {
      missing.push(change.id);
      continue;
    }
    const props: Record<string, unknown> = {};
    const had = shape.props as Record<string, unknown>;
    if (change.text !== undefined) {
      if ("richText" in had) props.richText = toRichText(change.text);
      else if ("text" in had) props.text = change.text;
    }
    if (change.latex !== undefined && shape.type === "math") props.latex = change.latex;
    if (change.steps !== undefined && shape.type === "steps") props.steps = stepsAfter(had.steps, change.steps);
    if (shape.type === "numberline") {
      for (const key of ["min", "max", "step"] as const) if (typeof change[key] === "number") props[key] = change[key];
      if (typeof change.variable === "string" && /^[a-zA-Z]$/.test(change.variable)) props.variable = change.variable;
      if (change.points !== undefined) props.points = itemsAfter(had.points, change.points, (one) => ({ x: one.x, open: one.open === true, text: one.label ?? "" }));
      if (change.intervals !== undefined)
        props.intervals = itemsAfter(had.intervals, change.intervals, (one) => ({
          from: one.from ?? null,
          to: one.to ?? null,
          fromOpen: one.fromOpen === true,
          toOpen: one.toOpen === true,
        }));
    }
    if (change.title !== undefined && shape.type === "desmos") props.title = change.title;
    if (change.w !== undefined && "w" in had) props.w = change.w;
    if (change.h !== undefined && "h" in had) props.h = change.h;
    if (change.color !== undefined && "color" in had)
      props.color = shape.type === "math" ? change.color : colorOf(change.color, had.color as never);
    editor.updateShape({
      id: shape.id,
      type: shape.type,
      ...(change.x !== undefined ? { x: change.x } : {}),
      ...(change.y !== undefined ? { y: change.y } : {}),
      props,
    } as never);
  }
  return missing;
}

/** Take shapes off the board, as one step a person can undo. The ids that were already gone. */
export function remove(editor: Editor, ids: string[]): string[] {
  editor.markHistoryStoppingPoint("tutor removes from the board");
  const present = ids.filter((id) => editor.getShape(id as TLShapeId));
  editor.deleteShapes(present as TLShapeId[]);
  return ids.filter((id) => !present.includes(id));
}

/** Change a Desmos graph on the board. Returns its new short form. */
export async function editGraph(editor: Editor, id: string, change: GraphChange) {
  const shape = editor.getShape(id as TLShapeId);
  if (!shape || shape.type !== "desmos") throw new Error(`no Desmos graph ${id} on the board`);
  const state = await editState((shape.props as { state: unknown }).state, change);
  editor.markHistoryStoppingPoint("tutor changes a graph");
  editor.updateShape({ id: shape.id, type: "desmos", props: { state } } as never);
  return specOf(state);
}
