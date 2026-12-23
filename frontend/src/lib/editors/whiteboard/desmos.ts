/**
 * Desmos, loaded once, from the backend's proxy of the API script (which
 * holds the API key -- see `backend/routes/desmos.py`).
 */
declare global {
  interface Window {
    Desmos?: any;
  }
}

/** One Desmos expression, as Desmos's own `setExpression` takes it; `latex` is what it draws. */
export type DesmosExpression = {
  id?: string;
  latex?: string;
  color?: string;
  hidden?: boolean;
  [more: string]: unknown;
};

/** The part of the plane a graph shows. */
export type Viewport = { xmin: number; xmax: number; ymin: number; ymax: number };

/** A Desmos graph as the tutor (and the chat) describe it. */
export type GraphSpec = {
  expressions: DesmosExpression[];
  viewport?: Viewport;
  title?: string;
};

let script = "/desmos.js";
/** Where the Desmos API script is loaded from. Set before the first graph is drawn. */
export const setDesmosScript = (url: string) => (script = url);

let available = true;
/** Whether this deployment serves Desmos at all: the backend does only with a
 *  `DESMOS_API_KEY`. Without it the board offers no graph tool. */
export const setDesmosAvailable = (value: boolean) => (available = value);
/** See {@link setDesmosAvailable}. */
export const desmosAvailable = () => available;

let pendingLoad: Promise<any> | undefined;

const fetchScript = (attempt: number) =>
  new Promise<any>((resolve, reject) => {
    const tag = document.createElement("script");
    tag.src = attempt === 0 ? script : `${script}${script.includes("?") ? "&" : "?"}retry=${attempt}`;
    tag.onload = () => resolve(window.Desmos);
    tag.onerror = () => {
      tag.remove();
      reject(new Error("Could not load Desmos"));
    };
    document.head.appendChild(tag);
  });

/** Desmos, loaded once -- tried a second time before giving up, since one
 *  dropped connection should not be a graph that never appears. */
export function loadDesmos(): Promise<any> {
  if (window.Desmos) return Promise.resolve(window.Desmos);
  pendingLoad ??= fetchScript(0)
    .catch(() => new Promise((wait) => setTimeout(wait, 1200)).then(() => fetchScript(1)))
    .catch((reason) => {
      pendingLoad = undefined;
      throw reason;
    });
  return pendingLoad;
}

/**
 * Desmos states are built BY DESMOS: a calculator that is never shown takes
 * the short form (or a change to an existing state) and hands back its own
 * state object. That keeps the format exactly what `setState` expects, in
 * whatever version this API script speaks, and checks the expressions on the
 * way through.
 */
async function withHiddenCalculator<T>(use: (calculator: any) => T): Promise<T> {
  const Desmos = await loadDesmos();
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;left:-10000px;top:0;width:400px;height:300px";
  document.body.appendChild(host);
  const calculator = Desmos.GraphingCalculator(host, { expressions: true });
  try {
    return use(calculator);
  } finally {
    calculator.destroy();
    host.remove();
  }
}

const apply = (calculator: any, change: GraphChange) => {
  for (const id of change.remove ?? []) calculator.removeExpression({ id });
  for (const [i, expression] of (change.expressions ?? []).entries())
    calculator.setExpression({
      ...expression,
      id: expression.id ?? `t${Date.now().toString(36)}${i}`,
    });
  if (change.viewport)
    calculator.setMathBounds({
      left: change.viewport.xmin,
      right: change.viewport.xmax,
      bottom: change.viewport.ymin,
      top: change.viewport.ymax,
    });
};

/** A change to a graph, as the tutor asks for one: expressions set by id, some removed, a new viewport. */
export type GraphChange = {
  /** Set by `id`: changed if there, added if not. */
  expressions?: DesmosExpression[];
  /** Ids of expressions to take out. */
  remove?: string[];
  viewport?: Viewport;
};

/** The change that makes a graph's expressions `after.expressions`, told apart by id, and its viewport `after.viewport`: only what differs, so an expression left alone keeps its color. */
export const graphChange = (before: GraphSpec, after: Partial<GraphSpec>): GraphChange => {
  const knownById = new Map(before.expressions.map((one) => [one.id, JSON.stringify(one)]));
  const wantedIds = new Set(after.expressions?.map((one) => one.id));
  return {
    expressions: after.expressions?.filter((one) => one.id === undefined || knownById.get(one.id) !== JSON.stringify(one)),
    remove: after.expressions && before.expressions.flatMap(({ id }) => (id !== undefined && !wantedIds.has(id) ? [id] : [])),
    viewport: after.viewport,
  };
};

/** A full Desmos state from the short form. */
export const stateFrom = (spec: GraphSpec) =>
  withHiddenCalculator((calculator) => {
    calculator.setBlank();
    apply(calculator, {
      expressions: spec.expressions,
      viewport: spec.viewport ?? { xmin: -10, xmax: 10, ymin: -7, ymax: 7 },
    });
    return calculator.getState();
  });

/** A state with a change applied: expressions by id replaced or added,
 *  `remove` deleted, the viewport moved. */
export const editState = (state: any, change: GraphChange) =>
  withHiddenCalculator((calculator) => {
    if (state) calculator.setState(state);
    else calculator.setBlank();
    apply(calculator, change);
    return calculator.getState();
  });

/** The short form of a Desmos state: what the tutor needs to read a graph. */
export function specOf(state: any): GraphSpec {
  const list: any[] = state?.expressions?.list ?? [];
  return {
    expressions: list
      .filter((e) => e.type === "expression" && (e.latex ?? "") !== "")
      .map((e) => ({
        id: e.id,
        latex: e.latex,
        ...(e.hidden ? { hidden: true } : {}),
        ...(e.sliderBounds ? { sliderBounds: e.sliderBounds } : {}),
      })),
    viewport: state?.graph?.viewport,
  };
}

// ── tests ────────────────────────────────────────────────────────────────────
import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace graphChange {
  /** only what differs is sent: an expression left alone keeps the color the student gave it */
  export type Differences = Table<
    typeof graphChange,
    [
      [
        args: [
          before: { expressions: [{ id: "a"; latex: "y=x" }, { id: "b"; latex: "y=2" }] },
          after: { expressions: [{ id: "a"; latex: "y=x" }, { latex: "y=3" }] },
        ],
        expected: { expressions: [{ latex: "y=3" }]; remove: ["b"] },
      ],
      [
        args: [before: { expressions: [{ id: "a"; latex: "y=x" }] }, after: { viewport: { xmin: 0; xmax: 1; ymin: 0; ymax: 1 } }],
        expected: { viewport: { xmin: 0; xmax: 1; ymin: 0; ymax: 1 } },
      ],
    ]
  >;
}
