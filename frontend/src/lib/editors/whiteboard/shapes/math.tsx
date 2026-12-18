/** @jsxImportSource react */
/**
 * Typeset math on the board: LaTeX, drawn by KaTeX.
 *
 * Double-click to edit the LaTeX; the shape sizes itself to what it draws.
 * Resizing it scales the type.
 */
import {
  BaseBoxShapeUtil,
  HTMLContainer,
  T,
  type RecordProps,
  type TLBaseShape,
  type TLResizeInfo,
  stopEventPropagation,
  useEditor,
  useValue,
} from "tldraw";
import katex from "katex";
import "katex/dist/katex.min.css";
import { useLayoutEffect, useMemo, useRef } from "react";

/** Typeset math on a board: `latex`, drawn by KaTeX at font `size`. */
export type MathShape = TLBaseShape<
  "math",
  { w: number; h: number; latex: string; size: number; color: string }
>;

const PAD = 8;

function MathView({ shape }: { shape: MathShape }) {
  const editor = useEditor();
  const mathBox = useRef<HTMLDivElement>(null);
  const editing = useValue(
    "editing math",
    () => editor.getEditingShapeId() === shape.id,
    [editor, shape.id],
  );

  const html = useMemo(() => {
    try {
      return katex.renderToString(shape.props.latex || "\\square", {
        displayMode: true,
        throwOnError: false,
        output: "html",
      });
    } catch {
      return shape.props.latex;
    }
  }, [shape.props.latex]);

  // Fit the box to the typeset math.
  useLayoutEffect(() => {
    const element = mathBox.current;
    if (!element) return;
    const w = Math.ceil(element.scrollWidth) + PAD * 2;
    const h = Math.ceil(element.scrollHeight) + PAD * 2 + (editing ? 64 : 0);
    if (Math.abs(w - shape.props.w) > 1 || Math.abs(h - shape.props.h) > 1)
      editor.updateShape<MathShape>({
        id: shape.id,
        type: "math",
        props: { w, h },
      });
  });

  return (
    <HTMLContainer
      style={{
        width: shape.props.w,
        height: shape.props.h,
        pointerEvents: editing ? "all" : "none",
        color: shape.props.color,
        padding: PAD,
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
      }}
    >
      <div
        ref={mathBox}
        style={{ fontSize: shape.props.size, width: "max-content", lineHeight: 1.2 }}
        className="wsfs-board-math"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {editing ? (
        <textarea
          autoFocus
          defaultValue={shape.props.latex}
          spellCheck={false}
          placeholder="LaTeX, e.g. \frac{d}{dx} x^2 = 2x"
          onPointerDown={stopEventPropagation}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Escape" || (event.key === "Enter" && !event.shiftKey)) {
              event.preventDefault();
              editor.setEditingShape(null);
            }
          }}
          onChange={(event) =>
            editor.updateShape<MathShape>({
              id: shape.id,
              type: "math",
              props: { latex: event.currentTarget.value },
            })
          }
          style={{
            marginTop: 6,
            width: Math.max(240, shape.props.w - PAD * 2),
            height: 52,
            font: "13px ui-monospace, monospace",
            border: "1px solid #2d70b3",
            borderRadius: 4,
            padding: 4,
            resize: "none",
          }}
        />
      ) : null}
    </HTMLContainer>
  );
}

/** tldraw's definition of the `math` shape. */
export class MathShapeUtil extends BaseBoxShapeUtil<MathShape> {
  static override type = "math" as const;
  static override props: RecordProps<MathShape> = {
    w: T.number,
    h: T.number,
    latex: T.string,
    size: T.number,
    color: T.string,
  };

  override getDefaultProps(): MathShape["props"] {
    return { w: 120, h: 60, latex: "", size: 24, color: "#1e1e1e" };
  }

  override canEdit = () => true;
  override isAspectRatioLocked = () => true;

  override component(shape: MathShape) {
    return <MathView shape={shape} />;
  }

  override indicator(shape: MathShape) {
    return <rect width={shape.props.w} height={shape.props.h} />;
  }

  /** Resizing scales the type; the box follows the type. */
  override onResize(shape: MathShape, info: TLResizeInfo<MathShape>) {
    const scale = Math.max(0.2, Math.abs(info.scaleX));
    return {
      props: {
        size: Math.max(8, Math.min(160, info.initialShape.props.size * scale)),
      },
    };
  }

  /** In a picture of the board: the LaTeX itself, which a reader (or the
   *  tutor, who also gets it as text) can still read. */
  override toSvg(shape: MathShape) {
    return (
      <text
        x={PAD}
        y={PAD + shape.props.size}
        fontSize={shape.props.size * 0.8}
        fontFamily="ui-monospace, monospace"
        fill={shape.props.color}
      >
        {shape.props.latex}
      </text>
    );
  }
}
