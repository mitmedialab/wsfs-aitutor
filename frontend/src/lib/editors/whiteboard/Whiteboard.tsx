/** @jsxImportSource react */
/**
 * The whiteboard itself: tldraw, on a `BoardRoom`, with Desmos and math.
 *
 * Mounted from Svelte by `mountBoard` -- the rest of the app knows nothing
 * about React. Loaded lazily (see `BoardView.svelte`), so nobody who never
 * opens a board downloads any of this.
 */
import {
  ArrowDownToolbarItem,
  ArrowLeftToolbarItem,
  ArrowRightToolbarItem,
  ArrowToolbarItem,
  ArrowUpToolbarItem,
  AssetToolbarItem,
  BaseBoxShapeTool,
  CheckBoxToolbarItem,
  CloudToolbarItem,
  DefaultToolbar,
  DiamondToolbarItem,
  DrawToolbarItem,
  EllipseToolbarItem,
  EraserToolbarItem,
  FrameToolbarItem,
  HandToolbarItem,
  HexagonToolbarItem,
  HighlightToolbarItem,
  LaserToolbarItem,
  LineToolbarItem,
  NoteToolbarItem,
  OvalToolbarItem,
  RectangleToolbarItem,
  RhombusToolbarItem,
  SelectToolbarItem,
  StarToolbarItem,
  TextToolbarItem,
  ToolbarItem,
  TriangleToolbarItem,
  XBoxToolbarItem,
  type TLShape,
  type TLUiOverrides,
  Box,
  Tldraw,
  createShapeId,
  createTLStore,
  defaultBindingUtils,
  defaultShapeUtils,
  useEditor,
  type Editor,
  type TLComponents,
} from "tldraw";
import "tldraw/tldraw.css";
import { getAssetUrlsByImport } from "@tldraw/assets/imports.vite";
import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { assetStore, type AssetHost } from "./assets";
import { bindPresence, bindStore, type Awareness } from "./binding";
import { CrashRecovery, TldrawAutoRecoverFallback } from "./crash-recovery";
import type { TLRecord } from "tldraw";
import type { TextRecords } from "./text-records";
import { DesmosShapeUtil } from "./shapes/desmos";
import { MathShapeUtil } from "./shapes/math";
import { NumberLineShapeUtil } from "./shapes/numberline";
import { StepsShapeUtil } from "./shapes/steps";
import { desmosAvailable, stateFrom } from "./desmos";
import { stepsJson } from "./steps";

/** The board's own shapes, beside tldraw's: a Desmos graph, typeset math, worked steps and a number line. */
export const shapeUtils = [DesmosShapeUtil, MathShapeUtil, StepsShapeUtil, NumberLineShapeUtil];
// -- the math tools --------------------------------------------------------------

/**
 * Graph and Math as tldraw TOOLS, like the rectangle or the note: pick one,
 * then click to place a shape (or drag to size it). Either opens for editing
 * straight away -- a blank graph with its expression list, or a math box
 * waiting for LaTeX. The bar above the board does the same in one click.
 */
/**
 * A box tool whose new shape opens for editing as soon as it is made.
 *
 * tldraw's box tools leave a new shape merely selected, and only call
 * `onCreate` for one that was DRAGGED out -- a click makes the shape and
 * goes straight back to the select tool. So it is done on the way out:
 * whatever of this tool's type is selected then, and was not before, is new.
 */
abstract class EditOnCreateTool extends BaseBoxShapeTool {
  #before = new Set<string>();

  override onEnter() {
    this.#before = new Set(this.editor.getSelectedShapeIds());
  }

  override onExit() {
    const createdShape = this.editor.getOnlySelectedShape();
    if (!createdShape || createdShape.type !== this.shapeType || this.#before.has(createdShape.id))
      return;
    this.#edit(createdShape.id);
  }

  override onCreate(shape: TLShape | null) {
    if (shape) this.#edit(shape.id);
  }

  #edit(id: TLShape["id"]) {
    // After the tool has handed over to the select tool, which would
    // otherwise settle into plain selection on top of this.
    requestAnimationFrame(() => {
      if (!this.editor.getShape(id) || !this.editor.isIn("select.idle")) return;
      this.editor.select(id);
      this.editor.setEditingShape(id);
    });
  }
}

class DesmosTool extends EditOnCreateTool {
  static override id = "desmos";
  static override initial = "idle";
  override shapeType = "desmos";
}

class MathTool extends EditOnCreateTool {
  static override id = "math";
  static override initial = "idle";
  override shapeType = "math";
}

/** Worked steps: lines of math, each checked against the one before (`shapes/steps.tsx`). */
class StepsTool extends EditOnCreateTool {
  static override id = "steps";
  static override initial = "idle";
  override shapeType = "steps";
}

/** A number line, for inequalities and intervals (`shapes/numberline.tsx`). */
class NumberLineTool extends EditOnCreateTool {
  static override id = "numberline";
  static override initial = "idle";
  override shapeType = "numberline";
}

const tools = [DesmosTool, MathTool, StepsTool, NumberLineTool];

const svg = (body: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`,
  )}`;

/** tldraw draws a tool's icon from a URL by name; these two are ours. */
const assetUrls = (() => {
  const urls = getAssetUrlsByImport();
  return {
    ...urls,
    icons: {
      ...urls.icons,
      "wsfs-graph": svg(
        '<path d="M3 3v18h18"/><path d="M5 17c3-8 6-12 9-6s4 2 6-4"/>',
      ),
      "wsfs-math": svg('<path d="M18 5H6l6 7-6 7h12"/>'),
      "wsfs-steps": svg('<path d="M4 6h10M4 12h10M4 18h10"/><path d="M17 6l1.5 1.5L21 5M17 12l1.5 1.5L21 11"/>'),
      "wsfs-numberline": svg('<path d="M2 14h20M5 11v6M12 11v6M19 11v6"/><circle cx="8.5" cy="8" r="2"/><path d="M8.5 8h8"/>'),
    },
  } as ReturnType<typeof getAssetUrlsByImport>;
})();

const overrides: TLUiOverrides = {
  tools(editor, all) {
    return {
      ...all,
      desmos: {
        id: "desmos",
        label: "tool.desmos" as never,
        icon: "wsfs-graph" as never,
        onSelect: () => editor.setCurrentTool("desmos"),
      },
      math: {
        id: "math",
        label: "tool.math" as never,
        icon: "wsfs-math" as never,
        onSelect: () => editor.setCurrentTool("math"),
      },
      steps: {
        id: "steps",
        label: "tool.steps" as never,
        icon: "wsfs-steps" as never,
        onSelect: () => editor.setCurrentTool("steps"),
      },
      numberline: {
        id: "numberline",
        label: "tool.numberline" as never,
        icon: "wsfs-numberline" as never,
        onSelect: () => editor.setCurrentTool("numberline"),
      },
    };
  },
  translations: {
    en: {
      "tool.desmos": "Graph (Desmos)",
      "tool.math": "Math (LaTeX)",
      "tool.steps": "Worked steps (checked)",
      "tool.numberline": "Number line",
    },
  },
};

/** tldraw's own toolbar, in its own order, with Graph and Math right after
 *  the pen and eraser -- early, so they are not the first to fold away into
 *  the overflow menu on a narrow board. */
function Toolbar() {
  return (
    <DefaultToolbar>
      <SelectToolbarItem />
      <HandToolbarItem />
      <DrawToolbarItem />
      <EraserToolbarItem />
      {desmosAvailable() && <ToolbarItem tool="desmos" />}
      <ToolbarItem tool="math" />
      <ToolbarItem tool="steps" />
      <ToolbarItem tool="numberline" />
      <ArrowToolbarItem />
      <TextToolbarItem />
      <NoteToolbarItem />
      <AssetToolbarItem />
      <RectangleToolbarItem />
      <EllipseToolbarItem />
      <TriangleToolbarItem />
      <DiamondToolbarItem />
      <HexagonToolbarItem />
      <OvalToolbarItem />
      <RhombusToolbarItem />
      <StarToolbarItem />
      <CloudToolbarItem />
      <ToolbarItem tool="heart" />
      <XBoxToolbarItem />
      <CheckBoxToolbarItem />
      <ArrowLeftToolbarItem />
      <ArrowUpToolbarItem />
      <ArrowDownToolbarItem />
      <ArrowRightToolbarItem />
      <LineToolbarItem />
      <HighlightToolbarItem />
      <LaserToolbarItem />
      <FrameToolbarItem />
    </DefaultToolbar>
  );
}

/** What {@link mountBoard} draws a board from. */
export type BoardOptions = {
  /** The board's records, read from and written to the file's shared text. */
  records: TextRecords<TLRecord>;
  /**
   * The file room's awareness, for cursors -- undefined while the room is
   * reaching nobody. It changes when the connection is made again, and the
   * board follows it (`mountBoard`'s `update`).
   */
  awareness?: Awareness;
  /** Show the board without letting anybody change it. */
  readonly?: boolean;
  /** Where pictures go and come from: the workspace's store. */
  assets: AssetHost;
  /** Who this is, for the cursor others see. */
  user: { id: string; name: string };
  /** The tldraw editor once it is made, and `undefined` when it goes (unmounted, or remounted after a crash). */
  onEditor: (editor: Editor | undefined) => void;
};

/** Put a new thing in the middle of what the person is looking at. */
async function insert(editor: Editor, kind: "desmos" | "math" | "steps" | "numberline") {
  const view = editor.getViewportPageBounds();
  const id = createShapeId();
  const [w, h] = { desmos: [480, 340], math: [160, 60], steps: [400, 120], numberline: [520, 134] }[kind];
  // The middle of the screen -- or, if something is in the way, just below
  // it, and below the next thing, so a new thing never covers an old one. The
  // whole box, not a corner: a wide number line added beside worked steps
  // would otherwise land half over them.
  const x = view.center.x - w / 2;
  let y = view.center.y - h / 2;
  for (let tries = 0; tries < 12; tries++) {
    const below = editor
      .getCurrentPageShapes()
      .map((shape) => editor.getShapePageBounds(shape))
      .find((bounds) => bounds && Box.Collides(bounds, new Box(x, y, w, h)));
    if (!below) break;
    y = below.maxY + 24;
  }
  if (kind === "desmos") {
    const state = await stateFrom({ expressions: [{ latex: "y=x^2" }] });
    editor.createShape({
      id,
      type: "desmos",
      x,
      y,
      props: { w, h, state, title: "" },
    } as never);
  } else if (kind === "steps") {
    editor.createShape({ id, type: "steps", x, y, props: { w, h, steps: stepsJson([{ text: "" }]) } } as never);
  } else if (kind === "numberline") {
    editor.createShape({ id, type: "numberline", x, y, props: { w, h } } as never);
  } else {
    editor.createShape({
      id,
      type: "math",
      x,
      y,
      props: { latex: "", size: 28, color: "#1e1e1e", w, h },
    } as never);
  }
  editor.select(id);
  editor.setEditingShape(id);
}

/** The things a board has that tldraw does not -- graphs, math, worked
 *  steps, number lines -- on their own bar so they never fold away into the
 *  toolbar's overflow. */
function Extras() {
  const editor = useEditor();
  const button: React.CSSProperties = {
    pointerEvents: "all",
    display: "flex",
    alignItems: "center",
    gap: 6,
    padding: "4px 10px",
    font: "500 13px system-ui, sans-serif",
    color: "#1f2328",
    background: "white",
    border: "1px solid #d0d7de",
    borderRadius: 8,
    boxShadow: "0 1px 2px rgba(0,0,0,.08)",
    cursor: "pointer",
  };
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
      {desmosAvailable() && (
        <button
          type="button"
          style={button}
          title="Add a Desmos graph (double-click it to edit)"
          data-testid="board-add-desmos"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => void insert(editor, "desmos")}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M3 3v18h18" />
            <path d="M5 17c3-8 6-12 9-6s4 2 6-4" />
          </svg>
          Graph
        </button>
      )}
      <button
        type="button"
        style={button}
        title="Add typeset math (LaTeX)"
        data-testid="board-add-math"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => void insert(editor, "math")}
      >
        <span style={{ font: "600 15px/1 serif" }}>∑</span>
        Math
      </button>
      <button
        type="button"
        style={button}
        title="Add worked steps: each line is checked against the one before"
        data-testid="board-add-steps"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => void insert(editor, "steps")}
      >
        <span style={{ font: "700 13px/1 system-ui", color: "#2f9e44" }}>✓</span>
        Steps
      </button>
      <button
        type="button"
        style={button}
        title="Add a number line, for inequalities and intervals"
        data-testid="board-add-numberline"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={() => void insert(editor, "numberline")}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M2 14h20M5 11v6M12 11v6M19 11v6" />
          <circle cx="8.5" cy="8" r="2" />
        </svg>
        Number line
      </button>
    </div>
  );
}

/**
 * No tools on the number keys. tldraw takes those on the whole page, focused
 * or not (`OverflowingToolbar`), unless an input has them, and Monaco types
 * into something that isn't one: with a board open in any tab, no digit could
 * be typed into code. The tools keep their letters, which go with focus.
 */
const options = { enableToolbarKeyboardShortcuts: false };

const components: TLComponents = {
  HelpMenu: null,
  DebugPanel: null,
  PageMenu: null,
  ErrorFallback: TldrawAutoRecoverFallback,
  TopPanel: Extras,
  Toolbar,
};

function BoardOnText({
  records,
  awareness,
  readonly = false,
  assets,
  user,
  onEditor,
}: BoardOptions) {
  const store = useMemo(
    () =>
      createTLStore({
        shapeUtils: [...defaultShapeUtils, ...shapeUtils],
        bindingUtils: defaultBindingUtils,
        assets: assetStore(assets),
      }),
    [assets],
  );
  const [ready, setReady] = useState(false);

  // The room is open before a board is mounted, so its text is already here.
  useEffect(() => {
    const stop = bindStore(store, records, readonly);
    setReady(true);
    return stop;
  }, [records, store, readonly]);

  useEffect(
    () => (awareness ? bindPresence(store, awareness, user) : undefined),
    [awareness, store, user],
  );

  if (!ready)
    return (
      <div style={{ padding: 16, font: "14px system-ui", color: "#57606a" }}>
        Opening the board…
      </div>
    );

  return (
    <Tldraw
      store={store}
      shapeUtils={shapeUtils}
      tools={tools}
      overrides={overrides}
      assetUrls={assetUrls}
      components={components}
      options={options}
      onMount={(editor) => {
        if (readonly) editor.updateInstanceState({ isReadonly: true });
        /**
         * THE KEYBOARD GOES WHERE FOCUS GOES, both ways. tldraw listens for its tool
         * keys on the whole document while it thinks it is focused, and
         * nothing tells it otherwise when somebody clicks into another
         * panel -- the board's text beside it, or another file's tab. Its
         * shortcuts then eat what they type there: `t`, `e`, `f`, `n`, the
         * arrows, a comma (found by agents typing into a JSON file just
         * after drawing). So it is told: focus or a press anywhere outside
         * the board takes the board's keyboard away.
         */
        const outside = (event: Event) => {
          const target = event.target as Node | null;
          if (target === null) return;
          // And back: a press or focus on the board gives it the keyboard again -- tldraw does not take it back itself.
          if (editor.getContainer().contains(target)) {
            if (!editor.getIsFocused()) editor.focus({ focusContainer: false });
          } else editor.blur({ blurContainer: false });
        };
        document.addEventListener("focusin", outside, true);
        document.addEventListener("pointerdown", outside, true);
        onEditor(editor);
        return () => {
          document.removeEventListener("focusin", outside, true);
          document.removeEventListener("pointerdown", outside, true);
          onEditor(undefined);
        };
      }}
    />
  );
}

/**
 * Draw a board into `element`, with React, recovering by itself from
 * tldraw's disposed-editor crash (`crash-recovery.tsx`). Returns how to
 * change its options and how to take it down.
 */
export function mountBoard(element: HTMLElement, options: BoardOptions) {
  const root = createRoot(element);
  const render = (now: BoardOptions) =>
    root.render(
      <CrashRecovery onRecover={() => now.onEditor(undefined)}>
        <BoardOnText {...now} />
      </CrashRecovery>,
    );
  render(options);
  return {
    /** Render again with some options changed -- the awareness, after a reconnect. */
    update: (changes: Partial<BoardOptions>) =>
      render((options = { ...options, ...changes })),
    unmount: () => root.unmount(),
  };
}
