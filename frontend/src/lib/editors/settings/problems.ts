/**
 * Where a watched file stands, in words, and its problems at their fields.
 *
 * The server keeps, per file, the version in effect and the problems of the
 * version it last looked at (`backend/wsfs/watch.py`). A problem that
 * `blocks` kept that version from taking effect; one that doesn't is a note,
 * and the version took effect all the same.
 */
import type { Problem, WatchedState } from "../../client";
import { pathOf } from "./pointers";

/**
 * How a file stands:
 *
 *   - `in-effect`: the version it holds now is the one in effect, `since` then;
 *   - `checking`: it holds a version the server hasn't looked at yet;
 *   - `refused`: the server looked at the version it holds, and something blocks it;
 *   - `unsaved`: the server has no such file yet.
 *
 * Unless it is in effect, `previous` is when the version that IS in effect
 * took effect, or null when none has.
 */
export type Standing =
  | { kind: "in-effect"; since: string | null }
  | { kind: "checking" | "refused" | "unsaved"; previous: string | null };

export const standingOf = (state: WatchedState): Standing => {
  const previous = state.in_effect !== null ? state.in_effect_since : null;
  if (state.current === null) return { kind: "unsaved", previous };
  if (state.in_effect === state.current) return { kind: "in-effect", since: state.in_effect_since };
  if (state.looked_at !== state.current) return { kind: "checking", previous };
  return { kind: "refused", previous };
};

/** A moment, as the person reads one: their own date and time. */
export const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** What the top of the form says about where the file stands. */
export const standingWords = (standing: Standing): string => {
  if (standing.kind === "in-effect")
    return standing.since ? `In effect: the version of ${when(standing.since)}.` : "In effect.";
  const meanwhile = standing.previous
    ? ` The version of ${when(standing.previous)} is in effect until then.`
    : "";
  if (standing.kind === "checking") return `Not in effect yet: checking it now.${meanwhile}`;
  if (standing.kind === "unsaved") return `Not in effect yet: it hasn't been saved.${meanwhile}`;
  return `Not in effect yet: what is marked below has to be fixed first.${meanwhile}`;
};

/** Whether a problem keeps its version from taking effect; one that doesn't is a note. */
export const blocks = (problem: Problem) => problem.blocks !== false;

/**
 * Each problem's message put at its field, as the last thing in the field's
 * element (`find`: the element the form draws a path in). The ones with no
 * field on the form -- the whole file (""), or a part the form doesn't draw
 * -- are answered back, for the top of the form. `undo` takes them all away
 * again, before the form is drawn differently.
 */
export const placeProblems = (
  find: (path: string) => HTMLElement | undefined,
  problems: readonly Problem[],
  { stale = false }: { stale?: boolean } = {},
): { unplaced: Problem[]; undo: () => void } => {
  const unplaced: Problem[] = [];
  const added: HTMLElement[] = [];
  const marked: HTMLElement[] = [];
  for (const problem of problems) {
    const field = problem.where === "" ? undefined : find(pathOf(problem.where));
    if (!field) {
      unplaced.push(problem);
      continue;
    }
    const message = document.createElement("p");
    message.className = "settings-problem";
    message.dataset.region = "field-problem";
    message.dataset.blocks = String(blocks(problem));
    if (stale) message.dataset.stale = "";
    message.textContent = blocks(problem) ? problem.what : `Note: ${problem.what}`;
    field.append(message);
    added.push(message);
    // A field with a problem that blocks is marked as one, whatever notes it also has.
    if (field.dataset.problem !== "blocks") field.dataset.problem = blocks(problem) ? "blocks" : "note";
    marked.push(field);
  }
  return {
    unplaced,
    undo: () => {
      for (const message of added) message.remove();
      for (const field of marked) delete field.dataset.problem;
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { standingIn } from "./problems.harness";

declare namespace standingOf {
  /** versions are made-up ids: v1 older than v2 */
  export type Cases = Table<
    typeof standingIn,
    [
      [args: [current: "v2", lookedAt: "v2", inEffect: "v2"], expected: { kind: "in-effect"; since: "2026-12-01T15:00:00Z" }],
      [args: [current: "v2", lookedAt: "v1", inEffect: "v1"], expected: { kind: "checking"; previous: "2026-12-01T15:00:00Z" }],
      [args: [current: "v2", lookedAt: "v2", inEffect: "v1"], expected: { kind: "refused"; previous: "2026-12-01T15:00:00Z" }],
      [args: [current: "v2", lookedAt: "v2", inEffect: null], expected: { kind: "refused"; previous: null }],
      [args: [current: null, lookedAt: null, inEffect: null], expected: { kind: "unsaved"; previous: null }],
    ]
  >;
}

declare namespace standingWords {
  /** no version in effect: nothing to say about one meanwhile */
  export type NothingMeanwhile = Expect<
    Invoke<typeof standingWords, [standing: { kind: "refused"; previous: null }]>,
    "=",
    "Not in effect yet: what is marked below has to be fixed first."
  >;
}
