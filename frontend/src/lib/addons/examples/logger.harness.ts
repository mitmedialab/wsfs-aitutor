/** What `logger.ts`'s tests run. Imported there as a type only. */
import { fakeWorkspace } from "../fake";
import { logger } from "./logger";

/** A short session said to the logger, then one more event after it is detached. */
export const printed = () => {
  const lines: unknown[][] = [];
  const { handle, say } = fakeWorkspace();
  const detach = logger((...line) => lines.push(line)).attach(handle);
  const file = { entry: "E-1", path: "week-1/hello.py" };
  say("opened", file);
  say("acted", { kind: "edit", what: { inserted: "print('hi')" } });
  say("acted", { kind: "run", what: { entry: "E-1" } });
  say("ran", { ...file, ok: true });
  say("ran", { ...file, ok: false, because: "NameError: name 'x' is not defined" });
  detach();
  say("opened", { entry: "E-2", path: "week-1/after.py" });
  return lines;
};
