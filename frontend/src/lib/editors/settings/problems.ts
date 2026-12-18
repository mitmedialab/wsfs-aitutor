/**
 * Where a watched file stands, in words, and its problems at their fields.
 *
 * The server keeps, per file, the version in effect and the problems of the
 * version it last looked at (`backend/wsfs/watch.py`), and says of each
 * version when it was saved and by whom. A problem that `blocks` kept that
 * version from taking effect; one that doesn't is a note, and the version
 * took effect all the same.
 */
import type { Problem, WatchedState } from "../../client";
import { pathOf } from "./pointers";

/** The version in effect: since when, and who saved it, when the server can say. */
export type InEffect = { since: string | null; by: string | null };

/**
 * How a file stands:
 *
 *   - `in-effect`: the version it holds now is the one in effect, `since` then, saved `by` them;
 *   - `checking`: it holds a version the server hasn't looked at yet;
 *   - `refused`: the server looked at the version it holds, and something blocks it;
 *   - `unsaved`: the server has no such file yet.
 *
 * Unless it is in effect, `previous` is the version that IS in effect, or
 * null when none has taken effect.
 */
export type Standing =
  | ({ kind: "in-effect" } & InEffect)
  | { kind: "checking" | "refused" | "unsaved"; previous: InEffect | null };

export const standingOf = (state: WatchedState): Standing => {
  const previous = state.in_effect && { since: state.in_effect_since, by: state.in_effect.saved_by };
  if (state.current === null) return { kind: "unsaved", previous };
  if (previous && state.in_effect?.version === state.current) return { kind: "in-effect", ...previous };
  if (state.checked_version?.version !== state.current) return { kind: "checking", previous };
  return { kind: "refused", previous };
};

/**
 * A moment, as the person reads one, on their own clock: the time alone
 * today ("3:42 PM"), and the date with it on any other day.
 */
export const when = (iso: string, today: Date = new Date()) => {
  const at = new Date(iso);
  return at.toDateString() === today.toDateString()
    ? at.toLocaleTimeString(undefined, { timeStyle: "short" })
    : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** The version in effect, said after "in effect": " since 3:42 PM, saved by ada@example.edu". */
const inEffectWords = ({ since, by }: InEffect) =>
  `${since ? ` since ${when(since)}` : ""}${by ? `, saved by ${by}` : ""}`;

/** What the top of the form says about where the file stands. */
export const standingWords = (standing: Standing): string => {
  if (standing.kind === "in-effect") return `In effect${inEffectWords(standing)}.`;
  const meanwhile = standing.previous
    ? ` Until then, the version in effect${inEffectWords(standing.previous)}${standing.previous.by ? "," : ""} holds.`
    : "";
  if (standing.kind === "checking") return `Not in effect yet: checking it now.${meanwhile}`;
  if (standing.kind === "unsaved") return `Not in effect yet: it hasn't been saved.${meanwhile}`;
  return `Not in effect yet: what is marked below has to be fixed first.${meanwhile}`;
};

/**
 * Which version the problems are about, when it isn't the one the file holds
 * now: while a newer version is being checked, what is marked is the last
 * check's, and says so. Undefined when there are none, or they are about the
 * version the file holds.
 */
export const problemsAbout = (state: WatchedState): string | undefined => {
  const checkedVersion = state.checked_version;
  if (state.problems.length === 0 || checkedVersion === null || checkedVersion.version === state.current) return undefined;
  const savedWords = [checkedVersion.saved_at && `at ${when(checkedVersion.saved_at)}`, checkedVersion.saved_by && `by ${checkedVersion.saved_by}`]
    .filter(Boolean)
    .join(" ");
  return `What is marked is about the version saved${savedWords ? ` ${savedWords}` : " before"}, not the text as it is now.`;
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
): { unplacedProblems: Problem[]; undo: () => void } => {
  const unplacedProblems: Problem[] = [];
  const addedMessages: HTMLElement[] = [];
  const markedFields: HTMLElement[] = [];
  for (const problem of problems) {
    const field = problem.where === "" ? undefined : find(pathOf(problem.where));
    if (!field) {
      unplacedProblems.push(problem);
      continue;
    }
    const message = document.createElement("p");
    message.className = "settings-problem";
    message.dataset.region = "field-problem";
    message.dataset.blocks = String(blocks(problem));
    if (stale) message.dataset.stale = "";
    message.textContent = blocks(problem) ? problem.what : `Note: ${problem.what}`;
    field.append(message);
    addedMessages.push(message);
    // A field with a problem that blocks is marked as one, whatever notes it also has.
    if (field.dataset.problem !== "blocks") field.dataset.problem = blocks(problem) ? "blocks" : "note";
    markedFields.push(field);
  }
  return {
    unplacedProblems,
    undo: () => {
      for (const message of addedMessages) message.remove();
      for (const field of markedFields) delete field.dataset.problem;
    },
  };
};

// ── tests ────────────────────────────────────────────────────────────────────
import type { Expect, Invoke, Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { aboutIn, standingIn } from "./problems.harness";

declare namespace standingOf {
  /** versions are made-up ids: v1 older than v2; v1 is in effect since 15:00, saved by ada */
  export type Cases = Table<
    typeof standingIn,
    [
      [args: [current: "v2", lookedAt: "v2", inEffect: "v2"], expected: { kind: "in-effect"; since: "2026-12-01T15:00:00Z"; by: "ada@example.edu" }],
      [args: [current: "v2", lookedAt: "v1", inEffect: "v1"], expected: { kind: "checking"; previous: { since: "2026-12-01T15:00:00Z"; by: "ada@example.edu" } }],
      [args: [current: "v2", lookedAt: "v2", inEffect: "v1"], expected: { kind: "refused"; previous: { since: "2026-12-01T15:00:00Z"; by: "ada@example.edu" } }],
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
  /** who saved the version in effect, when the server can't say when */
  export type WhoSavedIt = Expect<
    Invoke<typeof standingWords, [standing: { kind: "in-effect"; since: null; by: "ada@example.edu" }]>,
    "=",
    "In effect, saved by ada@example.edu."
  >;
  /** and the version in effect meanwhile, by who saved it */
  export type Meanwhile = Expect<
    Invoke<typeof standingWords, [standing: { kind: "checking"; previous: { since: null; by: "ada@example.edu" } }]>,
    "=",
    "Not in effect yet: checking it now. Until then, the version in effect, saved by ada@example.edu, holds."
  >;
}

declare namespace problemsAbout {
  /** the problems are the last check's, of a version before the one the file holds now */
  export type Cases = Table<
    typeof aboutIn,
    [
      [args: [current: "v2", lookedAt: "v1", problems: 1], expected: "What is marked is about the version saved by bob@example.edu, not the text as it is now."],
      [args: [current: "v2", lookedAt: "v2", problems: 1], expected: undefined],
      [args: [current: "v2", lookedAt: "v1", problems: 0], expected: undefined],
      [args: [current: "v2", lookedAt: null, problems: 1], expected: undefined],
    ]
  >;
}
