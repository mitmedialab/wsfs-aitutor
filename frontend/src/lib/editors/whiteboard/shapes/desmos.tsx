/** @jsxImportSource react */
/**
 * A LIVE Desmos graph on the board.
 *
 * The old whiteboard put a screenshot of the calculator on the board, which
 * could not be changed once it was there. This is the calculator itself:
 *
 *   - Not editing: it shows the graph and ignores the pointer, so the shape
 *     can be selected, moved, resized -- and drawn over -- like any other.
 *   - Double-click (editing): the expression list opens and the calculator
 *     takes the pointer, wheel and keyboard: type, drag sliders, pan, zoom.
 *
 * Its whole Desmos state is in the shape's props, so a change made here
 * (by a person, or by the tutor through `board.ts`) reaches everybody.
 */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  type TLBaseShape,
  type RecordProps,
  type TLResizeInfo,
  resizeBox,
  stopEventPropagation,
  useEditor,
  useValue,
} from "tldraw";
import { useEffect, useRef, useState } from "react";
import { loadDesmos } from "../desmos";

/** A live Desmos graph on a board: `state` is Desmos's own saved state, whole. */
export type DesmosShape = TLBaseShape<
  "desmos",
  { w: number; h: number; state: any; title: string }
>;

/** The calculators on screen, by shape id -- so an export can take a fresh
 *  picture of one rather than a stale thumbnail. */
const live = new Map<string, any>();

/** A fresh PNG data URL of a graph on screen, at `w` by `h`; `undefined` when it is not on screen. */
export async function pictureOf(shapeId: string, w: number, h: number) {
  const calculator = live.get(shapeId);
  if (!calculator) return undefined;
  return new Promise<string>((resolve) =>
    calculator.asyncScreenshot(
      { width: w, height: h, targetPixelRatio: 2, showLabels: true },
      resolve,
    ),
  );
}

const QUIET_MS = 350;

function DesmosView({ shape }: { shape: DesmosShape }) {
  const editor = useEditor();
  const host = useRef<HTMLDivElement>(null);
  const calculator = useRef<any>(null);
  /** The state last written to or read from the props, as JSON -- so a
   *  change coming back from the store is not applied to the calculator
   *  that made it. */
  const knownState = useRef<string>("");
  const [failure, setFailure] = useState<string>();
  /** Set once the calculator exists. Desmos loads asynchronously, so a shape
   *  can be told to edit before there is a calculator to tell. */
  const [ready, setReady] = useState(false);

  const editing = useValue(
    "editing desmos",
    () => editor.getEditingShapeId() === shape.id,
    [editor, shape.id],
  );

  useEffect(() => {
    let gone = false;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    void loadDesmos()
      .then((Desmos) => {
        if (gone || !host.current) return;
        const instance = Desmos.GraphingCalculator(host.current, {
          expressions: false,
          settingsMenu: false,
          zoomButtons: false,
          keypad: false,
          border: false,
          lockViewport: true,
        });
        if (shape.props.state) instance.setState(shape.props.state, { allowUndo: false });
        knownState.current = JSON.stringify(instance.getState());
        calculator.current = instance;
        live.set(shape.id, instance);
        setReady(true);
        instance.observeEvent("change", () => {
          clearTimeout(quiet);
          quiet = setTimeout(() => {
            const state = instance.getState();
            const json = JSON.stringify(state);
            if (json === knownState.current) return;
            knownState.current = json;
            const current = editor.getShape<DesmosShape>(shape.id);
            if (!current) return;
            editor.updateShape<DesmosShape>({
              id: shape.id,
              type: "desmos",
              props: { state },
            });
          }, QUIET_MS);
        });
      })
      .catch((reason) => setFailure(String(reason)));
    return () => {
      gone = true;
      clearTimeout(quiet);
      live.delete(shape.id);
      calculator.current?.destroy();
      calculator.current = null;
    };
    // Mounted once per shape; later changes arrive through the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape.id]);

  // Somebody else (or the tutor) changed the graph.
  useEffect(() => {
    const instance = calculator.current;
    if (!instance || !shape.props.state) return;
    const json = JSON.stringify(shape.props.state);
    if (json === knownState.current) return;
    knownState.current = json;
    instance.setState(shape.props.state, { allowUndo: false });
  }, [shape.props.state]);

  /**
   * THE GRAPH STAYS PUT WHEN THE LIST OPENS.
   *
   * Desmos puts its expression list INSIDE the calculator, on the left, so
   * opening it would squeeze the graph into what is left. Instead, while it
   * is being edited the calculator grows leftwards by exactly the list's
   * width (`extra`), so the graph keeps its size and its place on the board,
   * and the part of the plane it shows is put back as it was (`keep`).
   */
  const [extra, setExtra] = useState(0);
  const listWidth = useRef(320);
  const keep = useRef<any>(null);

  const measureList = () =>
    host.current?.querySelector<HTMLElement>(".dcg-grapher")?.offsetLeft ?? 0;

  // The expression list and the pointer belong to the calculator only while
  // it is being edited.
  useEffect(() => {
    const instance = calculator.current;
    if (!instance) return;
    keep.current = instance.graphpaperBounds?.mathCoordinates ?? null;
    instance.updateSettings({
      expressions: editing,
      // Desmos folds the list away on a narrow calculator; editing is for it.
      expressionsCollapsed: !editing,
      settingsMenu: editing,
      zoomButtons: editing,
      lockViewport: !editing,
    });
    setExtra(editing ? listWidth.current : 0);
    if (!editing) return;
    {
      // The list opens to the LEFT of the graph: if that is off the edge of
      // what is on screen, slide the view over just enough to show it.
      const box = editor.getShapePageBounds(shape.id);
      const view = editor.getViewportPageBounds();
      const pad = 16 / editor.getZoomLevel();
      const short = box ? view.minX + pad - (box.minX - listWidth.current) : 0;
      if (short > 0) {
        const camera = editor.getCamera();
        editor.setCamera(
          { x: camera.x + short, y: camera.y, z: camera.z },
          { animation: { duration: 250 } },
        );
      }
    }
  }, [editing, ready]);

  // After every change of size: tell Desmos, put the view back, and check
  // the list is as wide as was guessed (it can change with the calculator).
  useEffect(() => {
    const instance = calculator.current;
    if (!instance) return;
    const keptBounds = keep.current;
    const settle = () => {
      instance.resize();
      if (keptBounds)
        instance.setMathBounds({
          left: keptBounds.left,
          right: keptBounds.right,
          bottom: keptBounds.bottom,
          top: keptBounds.top,
        });
    };
    settle();
    // AGAIN, TWO FRAMES ON: Desmos shows and hides its list a frame after
    // being told to, and a view put back before then is put back into a
    // graph that is about to change size under it.
    let frame = requestAnimationFrame(() => {
      settle();
      frame = requestAnimationFrame(settle);
    });
    const cancel = () => cancelAnimationFrame(frame);
    if (editing) {
      const measuredWidth = measureList();
      if (measuredWidth > 0 && Math.abs(measuredWidth - extra) > 1) {
        listWidth.current = measuredWidth;
        setExtra(measuredWidth);
        return cancel;
      }
    }
    keep.current = null;
    return cancel;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [extra, shape.props.w, shape.props.h]);

  return (
    <HTMLContainer
      style={{
        width: shape.props.w + extra,
        height: shape.props.h,
        marginLeft: -extra,
        pointerEvents: editing ? "all" : "none",
        background: "white",
        // An outline, not a thicker border: a border that changed width
        // would move the graph by a pixel or two.
        border: "1px solid #d0d7de",
        boxShadow: editing ? "0 0 0 2px #2d70b3, 0 6px 20px rgba(0,0,0,.15)" : undefined,
        borderRadius: 6,
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
      onPointerDown={editing ? stopEventPropagation : undefined}
      onWheelCapture={editing ? stopEventPropagation : undefined}
      onKeyDown={editing ? stopEventPropagation : undefined}
    >
      {shape.props.title ? (
        <div
          style={{
            font: "12px/1.6 system-ui, sans-serif",
            padding: "2px 8px",
            color: "#57606a",
            borderBottom: "1px solid #eaeef2",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {shape.props.title}
        </div>
      ) : null}
      {failure ? (
        <div style={{ padding: 12, font: "13px system-ui", color: "#cf222e" }}>
          {failure}
        </div>
      ) : (
        <div ref={host} style={{ flex: 1, minHeight: 0 }} />
      )}
      {!editing ? (
        <div
          style={{
            position: "absolute",
            right: 6,
            bottom: 4,
            font: "11px system-ui",
            color: "#8c959f",
            background: "rgba(255,255,255,.8)",
            padding: "0 4px",
            borderRadius: 3,
          }}
        >
          double-click to edit
        </div>
      ) : null}
    </HTMLContainer>
  );
}

/** tldraw's definition of the `desmos` shape: double-click to edit the graph. */
export class DesmosShapeUtil extends BaseBoxShapeUtil<DesmosShape> {
  static override type = "desmos" as const;
  static override props: RecordProps<DesmosShape> = {
    w: T.number,
    h: T.number,
    state: T.any,
    title: T.string,
  };

  override getDefaultProps(): DesmosShape["props"] {
    return { w: 480, h: 340, state: null, title: "" };
  }

  override canEdit = () => true;
  override canResize = () => true;
  override isAspectRatioLocked = () => false;

  override component(shape: DesmosShape) {
    return <DesmosView shape={shape} />;
  }

  override indicator(shape: DesmosShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={6} />;
  }

  override onResize(shape: DesmosShape, info: TLResizeInfo<DesmosShape>) {
    return resizeBox(shape, info);
  }

  /** In a picture of the board (and so in what the tutor sees): a fresh
   *  screenshot of the calculator. */
  override async toSvg(shape: DesmosShape) {
    const { w, h } = shape.props;
    const picture = await pictureOf(shape.id, Math.round(w), Math.round(h));
    if (!picture)
      return (
        <g>
          <rect width={w} height={h} fill="white" stroke="#d0d7de" />
          <text x={8} y={20} fontSize={14} fill="#57606a">
            Desmos graph
          </text>
        </g>
      );
    return <image href={picture} width={w} height={h} />;
  }
}
