/**
 * What `MaximizeArrangement.svelte`'s test snippets are handed, as `h`.
 * Imported by the component as a type only, so it never reaches a build.
 */
import { Maximized } from "./maximized.svelte";

export { needsRealLayout, sleep } from "$lib/harness";

export const maximized = () => new Maximized();

/**
 * Every value `apply` is called with, whatever `apply` is by then -- the
 * arrangement sets it once the grid has built itself, after this is made.
 */
export const recording = (held: Maximized) => {
  const told: boolean[] = [];
  let inner = held.apply;
  Object.defineProperty(held, "apply", {
    configurable: true,
    get: () => (to: boolean) => {
      told.push(to);
      inner(to);
    },
    set: (to: (to: boolean) => void) => (inner = to),
  });
  return told;
};

const widthOf = (shell: HTMLElement, region: string) => {
  const found = shell.querySelector<HTMLElement>(`[data-region="${region}"]`);
  return found ? Math.round(found.getBoundingClientRect().width) : 0;
};

export const widths = (shell: HTMLElement) => ({
  tree: widthOf(shell, "tree"),
  tutor: widthOf(shell, "tutor"),
  documents: widthOf(shell, "documents"),
});

/**
 * A tab is not a button, so this is the event a person's second click
 * produces rather than a call to anything.
 */
export const doubleClick = (shell: HTMLElement) => {
  const tab = shell.querySelector<HTMLElement>(".dv-default-tab");
  if (!tab) throw new Error("the dock drew no tab");
  tab.dispatchEvent(
    new MouseEvent("dblclick", { bubbles: true, cancelable: true }),
  );
};
