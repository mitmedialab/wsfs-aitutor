import type { WorkspaceAddOn } from "../index";

/**
 * AN EVENT LOGGER: prints what the workspace says -- `acted`, `ran`,
 * `opened` -- to the console. The smallest add-on there is, and the one to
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
      workspace.on("acted", ({ kind, what }) => print("[logger] acted:", kind, what)),
      workspace.on("ran", ({ path, ok, because }) =>
        print("[logger] ran:", path, ok ? "ok" : `failed (${because ?? "no reason given"})`),
      ),
      workspace.on("opened", ({ path }) => print("[logger] opened:", path)),
    ];
    return () => stops.forEach((stop) => stop());
  },
});

import type { Expect, Invoke } from "../../../../suede.nests/dsl.import.meta.vitest.ts";
import type { printed } from "./logger.harness";

declare namespace logger {
  /**
   * Each event printed as it is said, in order; nothing after it is
   * detached.
   */
  export type Prints = Expect<
    Invoke<typeof printed, []>,
    "=",
    [
      ["[logger] opened:", "week-1/hello.py"],
      ["[logger] acted:", "edit", { inserted: "print('hi')" }],
      ["[logger] acted:", "run", { entry: "E-1" }],
      ["[logger] ran:", "week-1/hello.py", "ok"],
      ["[logger] ran:", "week-1/hello.py", "failed (NameError: name 'x' is not defined)"],
    ]
  >;
}
