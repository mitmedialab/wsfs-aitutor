/** What `handles.ts`'s tests call: files reached by path in a workspace whose dock only remembers what it was asked to open. */
import { codeHands, createReach } from "./handles";
import type { Snapshot } from "./snapshot";

/** How files are reached in a workspace holding `paths`, each entry named by its path; what was opened is kept in `opened`. */
const reachIn = (paths: string[]) => {
  const opened: string[] = [];
  const snapshot = () => ({ entries: paths.map((path) => ({ entry: path, path })) }) as unknown as Snapshot;
  const openEntry = async ({ path }: { path: string }) => void opened.push(path);
  return { opened, snapshot, reach: createReach({ snapshot, openFiles: new Map(), openEntry }) };
};

/** Which file `path` opens in a workspace holding `paths`. */
export const openIn = async (paths: string[], path: string) => {
  const { opened, reach } = reachIn(paths);
  await reach.openPath(path);
  return opened;
};

/** The tutor's change to `path`, applied in a workspace holding `paths`: what the student is told, and what was opened. */
export const applyIn = async (paths: string[], path: string) => {
  const { opened, snapshot, reach } = reachIn(paths);
  const hands = codeHands({
    workspace: {} as never,
    snapshot,
    openFiles: new Map(),
    reach,
    reportAction: () => {},
    limits: () => ({ readonly: false, aside: false, addons: [] }),
  });
  return { outcome: await hands.apply(path, "a", "b"), opened };
};
