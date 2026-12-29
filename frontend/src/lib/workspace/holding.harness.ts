/** What `holding.ts`'s test calls. Imported by it as a type only. */
import { holding } from "./holding";

/** A kernel waits for a file as it starts, and only then is a terminal given it. What the terminal is told, until the file is there. */
export const waitBeforeAnybodyLooks = () => {
  const kernel = {};
  const told: (string | undefined)[] = [];
  const isOver = holding.begin(kernel, { doing: "read", path: "main.py", withdraw: () => undefined });
  holding.by(kernel, (wait) => told.push(wait && `${wait.doing} ${wait.path}`));
  isOver();
  return told;
};
