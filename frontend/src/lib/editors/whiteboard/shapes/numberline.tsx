/** @jsxImportSource react */
/**
 * A number line on the board: points (• included, ○ not) and intervals,
 * bounded or running off either end -- with each interval said underneath
 * as an inequality and in interval notation, so the picture, the
 * inequality and the notation are side by side.
 *
 * Double-click to edit. Then: with "Point", click the line to put a point
 * there; with "Interval", drag along it (past either end for a ray). Drag a
 * point or an interval's end to move it -- it snaps to the ticks, finer
 * with Shift. Click one to select it: open/closed, its label, delete. The
 * range and spacing are fields in the bar. See `../numberline.ts` for how
 * several students in one line at once merge.
 */
import { BaseBoxShapeUtil, HTMLContainer, T, stopEventPropagation, useEditor, useValue, type RecordProps, type TLBaseShape } from "tldraw";
import { useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  changeItem,
  inequality,
  intervalsJson,
  newItemId,
  notation,
  pointsJson,
  readLine,
  snap,
  withItem,
  withoutItem,
  type Line,
} from "../numberline";
import { MergedInput } from "./merged-input";

/** A number line on a board: `points` and `intervals` are keyed by id and read by `readLine` (`numberline.ts`). */
export type NumberLineShape = TLBaseShape<
  "numberline",
  { w: number; h: number; color: string; min: number; max: number; step: number; variable: string; points: unknown; intervals: unknown }
>;

const PAD = 28;
const BAR = 30;
const AXIS = 52;
const CAPTION = 18;

/** Height the line needs: the axis, and a caption line per interval. */
const heightFor = (line: Line, editing: boolean) => AXIS + 34 + CAPTION * Math.max(1, line.intervals.length) + (editing ? BAR : 0);

const tickLabel = (n: number) => (Number.isInteger(n) ? String(n) : String(Number(n.toFixed(3)))).replace("-", "−");

/** The drawing, shared by the shape on the board and its picture (`toSvg`). */
function Drawing({ line, w, color, selected, top = 0 }: { line: Line; w: number; color: string; selected?: string; top?: number }) {
  const span = line.max - line.min;
  const xOf = (v: number) => PAD + ((v - line.min) / span) * (w - 2 * PAD);
  const y = top + AXIS;
  const ticks: number[] = [];
  for (let v = Math.ceil(line.min / line.step) * line.step; v <= line.max + 1e-9; v += line.step) ticks.push(Number(v.toFixed(6)));
  const labelEvery = Math.max(1, Math.ceil(ticks.length / Math.max(1, Math.floor((w - 2 * PAD) / 34))));
  const end = (x: number, open: boolean, key: string, id: string, which: string) => (
    <circle
      key={key}
      data-region="numberline-end"
      data-item={id}
      data-end={which}
      cx={x}
      cy={y - 14}
      r={6}
      fill={open ? "white" : color}
      stroke={color}
      strokeWidth={2.5}
      style={{ cursor: "ew-resize" }}
    />
  );
  return (
    <g>
      <line x1={PAD - 16} y1={y} x2={w - PAD + 16} y2={y} stroke="#1e1e1e" strokeWidth={2} />
      <path d={`M ${PAD - 16} ${y} l 8 -5 m -8 5 l 8 5 M ${w - PAD + 16} ${y} l -8 -5 m 8 5 l -8 5`} stroke="#1e1e1e" strokeWidth={2} fill="none" />
      {ticks.map((v, n) => (
        <g key={`t${v}`}>
          <line x1={xOf(v)} y1={y - 5} x2={xOf(v)} y2={y + 5} stroke="#1e1e1e" strokeWidth={v === 0 ? 2 : 1.2} />
          {n % labelEvery === 0 ? (
            <text x={xOf(v)} y={y + 20} fontSize={12} textAnchor="middle" fill="#57606a" fontFamily="system-ui, sans-serif">
              {tickLabel(v)}
            </text>
          ) : null}
        </g>
      ))}
      {line.intervals.map((one) => {
        const from = one.from === null ? PAD - 14 : xOf(Math.max(line.min, Math.min(line.max, one.from)));
        const to = one.to === null ? w - PAD + 14 : xOf(Math.max(line.min, Math.min(line.max, one.to)));
        const chosen = selected === one.id;
        return (
          <g key={one.id} data-region="numberline-interval" data-item={one.id}>
            <line x1={from} y1={y - 14} x2={to} y2={y - 14} stroke={color} strokeWidth={chosen ? 8 : 6} strokeLinecap="butt" opacity={0.85} />
            {one.from === null ? (
              <path d={`M ${from} ${y - 14} l 9 -6 v 12 z`} fill={color} />
            ) : (
              end(from, one.fromOpen, `${one.id}f`, one.id, "from")
            )}
            {one.to === null ? <path d={`M ${to} ${y - 14} l -9 -6 v 12 z`} fill={color} /> : end(to, one.toOpen, `${one.id}t`, one.id, "to")}
          </g>
        );
      })}
      {line.points.map((one) => (
        <g key={one.id} data-region="numberline-point" data-item={one.id} style={{ cursor: "ew-resize" }}>
          <circle cx={xOf(one.x)} cy={y} r={selected === one.id ? 8 : 6.5} fill={one.open ? "white" : color} stroke={color} strokeWidth={2.5} />
          {one.label ? (
            <text x={xOf(one.x)} y={y - 30} fontSize={12} textAnchor="middle" fill={color} fontFamily="system-ui, sans-serif">
              {one.label}
            </text>
          ) : null}
        </g>
      ))}
      {line.intervals.map((one, n) => (
        <text
          key={`c${one.id}`}
          data-region="numberline-caption"
          x={PAD}
          y={y + 44 + n * CAPTION}
          fontSize={13}
          fill={color}
          fontFamily="system-ui, sans-serif"
          style={{ whiteSpace: "pre" }}
        >
          {`${inequality(one, line.variable)}      ${notation(one)}`}
        </text>
      ))}
    </g>
  );
}

type Drag =
  | { kind: "point"; id: string; hasMoved: boolean }
  | { kind: "end"; id: string; end: "from" | "to" }
  | { kind: "new-interval"; id: string };

function NumberLineView({ shape }: { shape: NumberLineShape }) {
  const editor = useEditor();
  const editing = useValue("editing number line", () => editor.getEditingShapeId() === shape.id, [editor, shape.id]);
  const line = useMemo(() => readLine(shape.props as unknown as Record<string, unknown>), [shape.props]);
  const [mode, setMode] = useState<"point" | "interval">("point");
  const [selected, setSelected] = useState<string | undefined>();
  const drag = useRef<Drag | undefined>(undefined);
  const svg = useRef<SVGSVGElement>(null);
  const { w } = shape.props;

  const change = (make: (props: NumberLineShape["props"]) => Partial<NumberLineShape["props"]>) => {
    const now = editor.getShape<NumberLineShape>(shape.id);
    if (!now) return;
    editor.updateShape<NumberLineShape>({ id: shape.id, type: "numberline", props: make(now.props) });
  };

  // Fits its captions -- written only by whoever is editing.
  useLayoutEffect(() => {
    if (!editing) return;
    const h = heightFor(line, true);
    if (Math.abs(h - shape.props.h) > 1) editor.updateShape<NumberLineShape>({ id: shape.id, type: "numberline", props: { h } });
  });

  /** The value under the pointer -- past either end of the line, null: a ray. */
  const valueAt = (event: React.PointerEvent, finely: boolean): { v: number; beyond: "left" | "right" | undefined } => {
    const box = svg.current!.getBoundingClientRect();
    const zoom = editor.getZoomLevel();
    const x = (event.clientX - box.left) / zoom;
    const v = line.min + ((x - PAD) / (w - 2 * PAD)) * (line.max - line.min);
    const beyond = x < PAD - 8 ? "left" : x > w - PAD + 8 ? "right" : undefined;
    return { v: Math.max(line.min, Math.min(line.max, snap(v, line.step, finely))), beyond };
  };

  const down = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!editing) return;
    event.stopPropagation();
    const target = (event.target as Element).closest("[data-item]") as SVGElement | null;
    const id = target?.dataset.item;
    const { v } = valueAt(event, event.shiftKey);
    svg.current!.setPointerCapture(event.pointerId);
    if (id && target?.dataset.end) {
      setSelected(id);
      drag.current = { kind: "end", id, end: target.dataset.end as "from" | "to" };
    } else if (id && line.points.some((one) => one.id === id)) {
      setSelected(id);
      drag.current = { kind: "point", id, hasMoved: false };
    } else if (id) {
      setSelected(id);
    } else if (mode === "point") {
      const newId = newItemId();
      change((props) => ({ points: withItem(props.points, newId, { x: v, open: false, text: "" }) }));
      setSelected(newId);
      drag.current = { kind: "point", id: newId, hasMoved: true };
    } else {
      const newId = newItemId();
      change((props) => ({ intervals: withItem(props.intervals, newId, { from: v, to: v, fromOpen: false, toOpen: false }) }));
      setSelected(newId);
      drag.current = { kind: "new-interval", id: newId };
    }
  };
  const move = (event: React.PointerEvent<SVGSVGElement>) => {
    const now = drag.current;
    if (!now) return;
    const { v, beyond } = valueAt(event, event.shiftKey);
    if (now.kind === "point") {
      now.hasMoved = true;
      if (line.points.find((one) => one.id === now.id)?.x !== v) change((props) => ({ points: changeItem(props.points, now.id, { x: v }) }));
    } else {
      const which = now.kind === "end" ? now.end : "to";
      const value = beyond === "left" ? (which === "from" ? null : v) : beyond === "right" ? (which === "to" ? null : v) : v;
      const current = line.intervals.find((one) => one.id === now.id);
      if (current && current[which] !== value) change((props) => ({ intervals: changeItem(props.intervals, now.id, { [which]: value }) }));
    }
  };
  const up = () => {
    drag.current = undefined;
  };

  const point = line.points.find((one) => one.id === selected);
  const interval = line.intervals.find((one) => one.id === selected);
  const chip = (active: boolean): React.CSSProperties => ({
    border: `1px solid ${active ? "#2d70b3" : "#d0d7de"}`,
    background: active ? "#ddeaf8" : "white",
    borderRadius: 4,
    font: "12px system-ui, sans-serif",
    padding: "2px 7px",
    cursor: "pointer",
  });
  const numberField = (key: "min" | "max" | "step", label: string) => (
    <label style={{ font: "11px system-ui", color: "#57606a", display: "flex", gap: 3, alignItems: "center" }}>
      {label}
      <input
        type="number"
        defaultValue={shape.props[key]}
        key={`${key}${shape.props[key]}`}
        step="any"
        data-region={`numberline-${key}`}
        onPointerDown={stopEventPropagation}
        onKeyDown={(event) => event.stopPropagation()}
        onChange={(event) => {
          const value = Number(event.currentTarget.value);
          if (Number.isFinite(value) && (key !== "step" || value > 0)) change(() => ({ [key]: value }));
        }}
        style={{ width: 46, font: "12px system-ui" }}
      />
    </label>
  );

  return (
    <HTMLContainer style={{ width: w, height: shape.props.h, pointerEvents: editing ? "all" : "none", overflow: "visible" }}>
      <div
        data-region="numberline"
        style={{ width: w, height: shape.props.h, boxSizing: "border-box", background: "white", border: `1.5px solid ${editing ? "#2d70b3" : "transparent"}`, borderRadius: 8 }}
      >
        {editing ? (
          <div style={{ display: "flex", gap: 6, alignItems: "center", height: BAR, padding: "0 8px", borderBottom: "1px solid #eaeef2", flexWrap: "nowrap", overflow: "hidden" }}>
            <button type="button" data-region="numberline-mode-point" style={chip(mode === "point")} onPointerDown={stopEventPropagation} onClick={() => setMode("point")}>
              • Point
            </button>
            <button type="button" data-region="numberline-mode-interval" style={chip(mode === "interval")} onPointerDown={stopEventPropagation} onClick={() => setMode("interval")}>
              ⟷ Interval
            </button>
            {point ? (
              <>
                <button type="button" data-region="numberline-open" style={chip(point.open)} onPointerDown={stopEventPropagation} onClick={() => change((props) => ({ points: changeItem(props.points, point.id, { open: !point.open }) }))}>
                  {point.open ? "○ open" : "• closed"}
                </button>
                <MergedInput
                  value={point.label}
                  placeholder="label"
                  data-region="numberline-label"
                  onValue={(value) => change((props) => ({ points: changeItem(props.points, point.id, { text: value }) }))}
                  style={{ width: 80, font: "12px system-ui", padding: "1px 4px" }}
                />
              </>
            ) : null}
            {interval ? (
              <>
                {interval.from !== null ? (
                  <button type="button" style={chip(interval.fromOpen)} onPointerDown={stopEventPropagation} onClick={() => change((props) => ({ intervals: changeItem(props.intervals, interval.id, { fromOpen: !interval.fromOpen }) }))}>
                    left {interval.fromOpen ? "○" : "•"}
                  </button>
                ) : null}
                {interval.to !== null ? (
                  <button type="button" style={chip(interval.toOpen)} onPointerDown={stopEventPropagation} onClick={() => change((props) => ({ intervals: changeItem(props.intervals, interval.id, { toOpen: !interval.toOpen }) }))}>
                    right {interval.toOpen ? "○" : "•"}
                  </button>
                ) : null}
              </>
            ) : null}
            {point || interval ? (
              <button
                type="button"
                data-region="numberline-delete"
                style={chip(false)}
                onPointerDown={stopEventPropagation}
                onClick={() => {
                  change((props) => (point ? { points: withoutItem(props.points, point.id) } : { intervals: withoutItem(props.intervals, interval!.id) }));
                  setSelected(undefined);
                }}
              >
                Delete
              </button>
            ) : null}
            <span style={{ flex: 1 }} />
            {numberField("min", "from")}
            {numberField("max", "to")}
            {numberField("step", "ticks")}
          </div>
        ) : null}
        <svg
          ref={svg}
          width={w}
          height={heightFor(line, false) - 3}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onDoubleClick={(event) => {
            // What is under the pointer, not the event's target: the line captured the pointer on the way down, so that is the line itself.
            const under = document.elementFromPoint(event.clientX, event.clientY);
            const id = (under?.closest("[data-item]") as SVGElement | null)?.dataset.item;
            const one = line.points.find((p) => p.id === id);
            if (one) {
              event.stopPropagation();
              change((props) => ({ points: changeItem(props.points, one.id, { open: !one.open }) }));
            }
          }}
          style={{ display: "block", touchAction: "none" }}
        >
          <Drawing line={line} w={w} color={shape.props.color} selected={editing ? selected : undefined} />
        </svg>
      </div>
    </HTMLContainer>
  );
}

/** tldraw's definition of the `numberline` shape. */
export class NumberLineShapeUtil extends BaseBoxShapeUtil<NumberLineShape> {
  static override type = "numberline" as const;
  static override props: RecordProps<NumberLineShape> = {
    w: T.number,
    h: T.number,
    color: T.string,
    min: T.number,
    max: T.number,
    step: T.number,
    variable: T.string,
    // Any JSON: read forgivingly (`readLine`).
    points: T.jsonValue,
    intervals: T.jsonValue,
  };

  override getDefaultProps(): NumberLineShape["props"] {
    return { w: 520, h: 104, color: "#1971c2", min: -5, max: 5, step: 1, variable: "x", points: pointsJson([]), intervals: intervalsJson([]) };
  }

  override canEdit = () => true;

  override component(shape: NumberLineShape) {
    return <NumberLineView shape={shape} />;
  }

  override indicator(shape: NumberLineShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={8} />;
  }

  /** Wider or narrower; the height is what the captions need. */
  override onResize(shape: NumberLineShape, info: { scaleX: number; initialShape: NumberLineShape }) {
    return { props: { w: Math.max(240, info.initialShape.props.w * Math.abs(info.scaleX)) } };
  }

  override toSvg(shape: NumberLineShape) {
    const line = readLine(shape.props as unknown as Record<string, unknown>);
    return (
      <g>
        <rect width={shape.props.w} height={heightFor(line, false)} rx={8} fill="white" />
        <Drawing line={line} w={shape.props.w} color={shape.props.color} />
      </g>
    );
  }
}
