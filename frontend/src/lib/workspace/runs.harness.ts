/**
 * What `runs.svelte.ts`'s tests call, over jsdom's `localStorage`, emptied
 * after every test. Imported by `runs.svelte.ts` as a type only.
 */
import { onTestFinished } from "vitest";
import { RunHistory } from "./runs.svelte";

/**
 * "Only the latest run" switched on, then the page reloaded: what the new
 * page shows of three runs, and what one that does not remember shows.
 */
export const acrossAReload = () => {
  onTestFinished(() => localStorage.clear());
  const before = new RunHistory();
  const all = before.selectShown(["run 1", "run 2", "run 3"]);
  before.onlyLatest = true;
  return {
    before: all,
    after: new RunHistory().selectShown(["run 1", "run 2", "run 3"]),
    withoutMemory: new RunHistory({ remember: false }).selectShown(["run 1", "run 2", "run 3"]),
  };
};
