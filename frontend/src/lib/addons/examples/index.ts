/**
 * The example add-ons, by the name `?addons=` gives them in development:
 * `/app/?addons=logger,nudge`. A new example is a line here.
 */
import type { WorkspaceAddOn } from "../index";
import { logger } from "./logger";
import { nudge } from "./nudge.svelte";

/** Each example add-on by its `?addons=` name, as a function that makes a fresh one. */
export const EXAMPLES: Record<string, () => WorkspaceAddOn> = {
  logger: () => logger(),
  /** Thirty seconds rather than the ordinary two minutes, to see it without waiting. */
  nudge: () => nudge({ seconds: 30 }),
};

/** The names in an `?addons=` value: comma-separated, spaces ignored, each once, in order. */
export const namesIn = (value: string | null) => {
  const names = [
    ...new Set(
      (value ?? "")
        .split(",")
        .map((name) => name.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  return {
    known: names.filter((name) => Object.hasOwn(EXAMPLES, name)),
    unknown: names.filter((name) => !Object.hasOwn(EXAMPLES, name)),
  };
};

/** The examples an `?addons=` value names, each made afresh. Unknown names are warned of and skipped. */
export const examplesNamed = (value: string | null): WorkspaceAddOn[] => {
  const { known, unknown } = namesIn(value);
  if (unknown.length > 0)
    console.warn(`?addons=: no example called ${unknown.join(", ")}; there are ${Object.keys(EXAMPLES).join(", ")}`);
  return known.map((name) => EXAMPLES[name]());
};

import type { Table } from "../../../../suede.nests/dsl.import.meta.vitest.ts";

declare namespace namesIn {
  export type ParsedNames = Table<
    typeof namesIn,
    [
      [args: [value: null], expected: { known: []; unknown: [] }],
      [args: [value: ""], expected: { known: []; unknown: [] }],
      [args: [value: "logger"], expected: { known: ["logger"]; unknown: [] }],
      [args: [value: "logger,nudge"], expected: { known: ["logger", "nudge"]; unknown: [] }],
      [args: [value: " Nudge , logger ,"], expected: { known: ["nudge", "logger"]; unknown: [] }],
      [args: [value: "logger,logger"], expected: { known: ["logger"]; unknown: [] }],
      [args: [value: "logger,confetti"], expected: { known: ["logger"]; unknown: ["confetti"] }],
      [args: [value: "toString,constructor"], expected: { known: []; unknown: ["tostring", "constructor"] }],
    ]
  >;
}
