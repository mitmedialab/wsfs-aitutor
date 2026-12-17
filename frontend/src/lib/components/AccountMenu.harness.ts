/**
 * For the test snippets of `AccountMenu.svelte`. Imported by it as a type
 * only, so it never reaches a build.
 */
export { sleep } from "$lib/harness";

/** The menu button (or any button) with this label or text. */
export const clickable = (panel: HTMLElement, label: string): HTMLElement => {
  const match = [...panel.querySelectorAll<HTMLElement>("button")].find(
    (button) => button.getAttribute("aria-label") === label || text(button) === label,
  );
  if (!match) throw new Error(`no control named "${label}"`);
  return match;
};

/** The menu, wherever it was portalled to. */
export const surface = (region: string): HTMLElement | null =>
  document.querySelector(`[data-region="${region}"]`);

export const text = (node: Element) => (node.textContent ?? "").replace(/\s+/g, " ").trim();

export const textIn = (region: string): string => {
  const match = surface(region);
  return match ? text(match) : "";
};

/** Each link in the region, as `[text, href]`. */
export const links = (region: string): [string, string | null][] =>
  [...(surface(region)?.querySelectorAll("a") ?? [])].map((a) => [text(a), a.getAttribute("href")]);

/** The menu item in the region whose text is `label`. */
export const item = (region: string, label: string): HTMLElement => {
  const match = [...(surface(region)?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])].find(
    (element) => text(element) === label,
  );
  if (!match) throw new Error(`no menu item "${label}"`);
  return match;
};

/** A stand-in for signing out that answers `outcome`, and counts its calls. */
export const signOuts = (outcome: boolean) => {
  const asked = {
    count: 0,
    signOut: async () => {
      asked.count++;
      return outcome;
    },
  };
  return asked;
};
