/** What `logger.ts`'s tests run. Imported there as a type only. */
import { fakeWorkspace } from "../fake";
import { logger } from "./logger";

/** A short session said to the logger, then one more event after it is detached. */
export const logSession = () => {
  const lines: unknown[][] = [];
  const { handle, say } = fakeWorkspace();
  const detach = logger((...line) => lines.push(line)).attach(handle);
  const file = { entry: "E-1", path: "week-1/hello.py" };
  say("fileOpen", file);
  say("action", { kind: "edit", what: { inserted: "print('hi')" } });
  say("action", { kind: "run", what: { entry: "E-1" } });
  say("runEnd", { ...file, ok: true });
  say("runEnd", { ...file, ok: false, because: "NameError: name 'x' is not defined" });
  detach();
  say("fileOpen", { entry: "E-2", path: "week-1/after.py" });
  return lines;
};
