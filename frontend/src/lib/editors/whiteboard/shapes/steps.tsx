/** @jsxImportSource react */
/**
 * Worked steps on the board: lines of math, each with its reason, each
 * checked against the line before (`../mathcheck.ts`) and marked -- ✓, ✗
 * with what is wrong ("loses a solution: x = 0"), ⚠, or ? when the checker
 * cannot tell. The point is the place a derivation went wrong, shown while
 * the student is still in it.
 *
 * Double-click to edit: each line's LaTeX and reason are fields, Enter adds
 * a line after, the arrows move a line, × takes it out. Several students
 * can be in one at once -- see `../steps.ts` for how its data merges.
 */
import { BaseBoxShapeUtil, HTMLContainer, T, stopEventPropagation, useEditor, useValue, type RecordProps, type TLBaseShape } from "tldraw";
import katex from "katex";
import "katex/dist/katex.min.css";
import { useLayoutEffect, useMemo, useRef } from "react";

import { MARK, type Verdict } from "../mathcheck";
import { addStep, moveStep, readSteps, removeStep, setStepText, stepsJson, verdicts, type Step } from "../steps";
import { MergedInput } from "./merged-input";

/** Worked steps on a board: `steps` is keyed by id and read by `readSteps` (`steps.ts`). */
export type StepsShape = TLBaseShape<"steps", { w: number; h: number; color: string; steps: unknown }>;

const TONE: Record<Verdict["mark"], string> = {
  ok: "#2f9e44",
  wrong: "#e03131",
  warn: "#e8590c",
  unknown: "#868e96",
  given: "#adb5bd",
};

const typeset = (latex: string) => {
  try {
    return katex.renderToString(latex || "\\square", { displayMode: false, throwOnError: false, output: "html" });
  } catch {
    return latex;
  }
};

function Mark({ verdict }: { verdict: Verdict | undefined }) {
  const mark = verdict?.mark ?? "given";
  return (
    <span
      data-region="step-mark"
      data-mark={mark}
      title={verdict?.note || (mark === "given" ? "the starting line" : "")}
      style={{
        flex: "0 0 22px",
        height: 22,
        borderRadius: 11,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        font: "700 13px system-ui, sans-serif",
        color: "white",
        background: mark === "given" ? "transparent" : TONE[mark],
        border: mark === "given" ? `1.5px dashed ${TONE.given}` : "none",
      }}
    >
      {MARK[mark]}
    </span>
  );
}

const button: React.CSSProperties = {
  border: "1px solid #d0d7de",
  background: "white",
  borderRadius: 4,
  font: "12px system-ui, sans-serif",
  padding: "1px 6px",
  cursor: "pointer",
  color: "#57606a",
};

function StepsView({ shape }: { shape: StepsShape }) {
  const editor = useEditor();
  const editing = useValue("editing steps", () => editor.getEditingShapeId() === shape.id, [editor, shape.id]);
  const steps = useMemo(() => readSteps(shape.props.steps), [shape.props.steps]);
  const stepVerdicts = verdicts(steps);
  const box = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | undefined>(undefined);

  /** Always from the shape as it is NOW -- a keystroke must not be written over the one before it. */
  const change = (make: (steps: unknown) => unknown) => {
    const now = editor.getShape<StepsShape>(shape.id);
    if (!now) return;
    editor.updateShape<StepsShape>({ id: shape.id, type: "steps", props: { steps: make(now.props.steps) } });
  };
  const addAfter = (after: string | undefined) => {
    let newId = "";
    change((raw) => {
      const result = addStep(raw, after);
      newId = result.id;
      return result.steps;
    });
    focusNext.current = newId;
  };

  // The box fits what it holds -- written only by whoever is editing, so two screens never argue over it.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || !editing) return;
    const h = Math.ceil(element.scrollHeight);
    if (Math.abs(h - shape.props.h) > 1) editor.updateShape<StepsShape>({ id: shape.id, type: "steps", props: { h } });
  });
  useLayoutEffect(() => {
    if (!focusNext.current) return;
    const field = box.current?.querySelector<HTMLInputElement>(`[data-step="${focusNext.current}"][data-field="text"]`);
    if (field) {
      field.focus();
      focusNext.current = undefined;
    }
  });

  return (
    <HTMLContainer
      style={{ width: shape.props.w, height: shape.props.h, pointerEvents: editing ? "all" : "none", overflow: "visible" }}
    >
      <div
        ref={box}
        data-region="steps"
        style={{
          width: shape.props.w,
          boxSizing: "border-box",
          background: "white",
          border: `1.5px solid ${editing ? "#2d70b3" : "#d0d7de"}`,
          borderRadius: 8,
          padding: "8px 10px",
          color: shape.props.color,
          font: "14px system-ui, sans-serif",
        }}
      >
        <div style={{ font: "600 11px system-ui", color: "#8c959f", textTransform: "uppercase", letterSpacing: 0.4, marginBottom: 4 }}>
          Worked steps{editing ? " -- each line is checked against the one before" : ""}
        </div>
        {steps.map((step: Step, n) => {
          const verdict = stepVerdicts[n];
          const note = verdict && verdict.mark !== "ok" && verdict.mark !== "given" && verdict.note;
          return (
            <div key={step.id} data-region="step" data-step={step.id} style={{ padding: "3px 0", borderTop: n === 0 ? "none" : "1px solid #f0f2f4" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minHeight: 26 }}>
                <Mark verdict={verdict} />
                <span style={{ flex: "1 1 auto", fontSize: 17 }} dangerouslySetInnerHTML={{ __html: typeset(step.text) }} />
                {!editing && step.why ? <span style={{ color: "#6e7781", fontStyle: "italic", fontSize: 13 }}>{step.why}</span> : null}
              </div>
              {note ? (
                <div data-region="step-note" style={{ marginLeft: 30, color: TONE[verdict.mark], fontSize: 12 }}>
                  {verdict.note}
                </div>
              ) : null}
              {editing ? (
                <div style={{ display: "flex", gap: 6, marginLeft: 30, marginTop: 3, alignItems: "center" }}>
                  <MergedInput
                    value={step.text}
                    data-step={step.id}
                    data-field="text"
                    data-region="step-latex"
                    placeholder="LaTeX, e.g. 2x + 3 = 7"
                    onValue={(value) => change((raw) => setStepText(raw, step.id, "text", value))}
                    onKey={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addAfter(step.id);
                      } else if (event.key === "Escape") editor.setEditingShape(null);
                    }}
                    style={{ flex: "1 1 60%", font: "13px ui-monospace, monospace", padding: "3px 5px", border: "1px solid #2d70b3", borderRadius: 4 }}
                  />
                  <MergedInput
                    value={step.why}
                    data-step={step.id}
                    data-field="why"
                    data-region="step-why"
                    placeholder="why"
                    onValue={(value) => change((raw) => setStepText(raw, step.id, "why", value))}
                    onKey={(event) => {
                      if (event.key === "Escape") editor.setEditingShape(null);
                    }}
                    style={{ flex: "1 1 40%", font: "12px system-ui", padding: "3px 5px", border: "1px solid #d0d7de", borderRadius: 4 }}
                  />
                  <button type="button" title="Move up" style={button} onPointerDown={stopEventPropagation} onClick={() => change((raw) => moveStep(raw, step.id, -1))}>
                    ↑
                  </button>
                  <button type="button" title="Move down" style={button} onPointerDown={stopEventPropagation} onClick={() => change((raw) => moveStep(raw, step.id, 1))}>
                    ↓
                  </button>
                  <button
                    type="button"
                    title="Remove this line"
                    data-region="step-remove"
                    style={button}
                    onPointerDown={stopEventPropagation}
                    onClick={() => change((raw) => removeStep(raw, step.id))}
                  >
                    ×
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
        {editing ? (
          <button
            type="button"
            data-region="step-add"
            style={{ ...button, marginTop: 6, marginLeft: 30 }}
            onPointerDown={stopEventPropagation}
            onClick={() => addAfter(steps.at(-1)?.id)}
          >
            + Add a line
          </button>
        ) : steps.length === 0 ? (
          <div style={{ color: "#8c959f", fontSize: 13 }}>Double-click to write the first line.</div>
        ) : null}
      </div>
    </HTMLContainer>
  );
}

/** tldraw's definition of the `steps` shape. */
export class StepsShapeUtil extends BaseBoxShapeUtil<StepsShape> {
  static override type = "steps" as const;
  static override props: RecordProps<StepsShape> = {
    w: T.number,
    h: T.number,
    color: T.string,
    // Any JSON: read forgivingly (`readSteps`), so a step a merge left odd never makes tldraw refuse the shape.
    steps: T.jsonValue,
  };

  override getDefaultProps(): StepsShape["props"] {
    return { w: 400, h: 120, color: "#1e1e1e", steps: stepsJson([{ text: "" }]) };
  }

  override canEdit = () => true;
  override canResize = () => true;

  override component(shape: StepsShape) {
    return <StepsView shape={shape} />;
  }

  override indicator(shape: StepsShape) {
    return <rect width={shape.props.w} height={shape.props.h} rx={8} />;
  }

  /** Only the width: the height is what the lines need. */
  override onResize(shape: StepsShape, info: { scaleX: number; initialShape: StepsShape }) {
    return { props: { w: Math.max(240, info.initialShape.props.w * Math.abs(info.scaleX)) } };
  }

  /** In a picture of the board (the tutor's too): each line's LaTeX, its mark and reason. */
  override toSvg(shape: StepsShape) {
    const steps = readSteps(shape.props.steps);
    const stepVerdicts = verdicts(steps);
    return (
      <g>
        <rect width={shape.props.w} height={shape.props.h} rx={8} fill="white" stroke="#d0d7de" />
        {steps.map((step, n) => {
          const verdict = stepVerdicts[n];
          const mark = verdict?.mark ?? "given";
          const y = 26 + n * 26;
          return (
            <g key={step.id}>
              <text x={12} y={y} fontSize={15} fontWeight={700} fill={TONE[mark]} fontFamily="system-ui, sans-serif">
                {MARK[mark] || "•"}
              </text>
              <text x={34} y={y} fontSize={15} fill={shape.props.color} fontFamily="ui-monospace, monospace">
                {step.text}
                {step.why ? `   (${step.why})` : ""}
                {verdict && (mark === "wrong" || mark === "warn") ? `   -- ${verdict.note}` : ""}
              </text>
            </g>
          );
        })}
      </g>
    );
  }
}
