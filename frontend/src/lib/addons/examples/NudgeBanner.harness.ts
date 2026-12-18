/**
 * What `NudgeBanner.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import type { FileOnScreen, WorkspaceHandle } from "../index";
import { Nudge } from "./nudge.svelte";

export { fakeWorkspace } from "../fake";

export const FILE_ON_SCREEN: FileOnScreen = {
  entry: "E-1",
  path: "week-2/loops.py",
  text: "for step in range(3):\n    print(step)\n",
};

/** A nudge attached to `handle`, with the ordinary two minutes. */
export const nudgeOn = (handle: WorkspaceHandle) => {
  const nudge = new Nudge();
  nudge.attach(handle);
  return nudge;
};

export const askButtonIn = (shell: HTMLElement) =>
  shell.querySelector<HTMLButtonElement>('[data-region="nudge-ask"]');
