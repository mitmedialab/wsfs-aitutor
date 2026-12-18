import type { WorkspaceAddOn } from "../index";

/**
 * AN EVENT LOGGER: prints what the workspace says -- `action`, `runEnd`,
 * `fileOpen` -- to the console. The smallest add-on there is, and the one to
 * start from: attach, listen, give back what undoes it.
 *
 * Turn it on in development with `?addons=logger`.
 *
 * @param print Where each line goes; `console.info` unless a test hands in
 * its own.
 */
export const logger = (
  print: (...line: unknown[]) => void = (...line) => console.info(...line),
): WorkspaceAddOn => ({
  attach: (workspace) => {
    const stops = [
      workspace.on("action", ({ kind, what }) => print("[logger] action:", kind, what)),
      workspace.on("runEnd", ({ path, ok, because }) =>
        print("[logger] runEnd:", path, ok ? "ok" : `failed (${because ?? "no reason given"})`),
      ),
      workspace.on("fileOpen", ({ path }) => print("[logger] fileOpen:", path)),
    ];
    return () => stops.forEach((stop) => stop());
  },
});

import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { logSession } from "./logger.harness";

declare namespace logger {
  /**
   * Each event printed as it is said, in order; nothing after it is
   * detached.
   */
  export type Prints = Expect<
    Invoke<typeof logSession, []>,
    "=",
    [
      ["[logger] fileOpen:", "week-1/hello.py"],
      ["[logger] action:", "edit", { inserted: "print('hi')" }],
      ["[logger] action:", "run", { entry: "E-1" }],
      ["[logger] runEnd:", "week-1/hello.py", "ok"],
      ["[logger] runEnd:", "week-1/hello.py", "failed (NameError: name 'x' is not defined)"],
    ]
  >;
}
