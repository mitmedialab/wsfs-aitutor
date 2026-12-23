/**
 * What `MaximizeArrangement.svelte`'s test snippets are handed, as `h`.
 * Imported by the component as a type only, so it never reaches a build.
 */
import { Maximization } from "./maximized.svelte";

export { needsRealLayout, sleep } from "$lib/harness";

export const createMaximization = () => new Maximization();

/**
 * Every value `apply` is called with, whatever `apply` is by then -- the
 * arrangement sets it once the grid has built itself, after this is made.
 */
export const recordApplies = (maximization: Maximization) => {
  const calls: boolean[] = [];
  let inner = maximization.apply;
  Object.defineProperty(maximization, "apply", {
    configurable: true,
    get: () => (to: boolean) => {
      calls.push(to);
      inner(to);
    },
    set: (to: (to: boolean) => void) => (inner = to),
  });
  return calls;
};

const widthOf = (shell: HTMLElement, region: string) => {
  const element = shell.querySelector<HTMLElement>(`[data-region="${region}"]`);
  return element ? Math.round(element.getBoundingClientRect().width) : 0;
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

export const press = (element: HTMLElement, key: string) =>
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
