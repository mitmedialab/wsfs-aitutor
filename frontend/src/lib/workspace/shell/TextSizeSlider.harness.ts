/**
 * What `TextSizeSlider.svelte`'s test snippets are handed, as `h`.
 *
 * Imported by the component as a type only, so it never reaches a build.
 */
import { TextSize } from "../textsize.svelte";

export { frames, needsRealLayout } from "$lib/harness";

/** Not remembered: a test must not read or write anybody's storage. */
export const unremembered = () => new TextSize("test", { remember: false });

export const sliderIn = (strip: HTMLElement): HTMLInputElement => {
  const found = strip.querySelector<HTMLInputElement>(
    '[data-region="text-size-slider"]',
  );
  if (!found) throw new Error("the strip drew no slider");
  return found;
};

/** Whether the readout is READ, which is not whether it is in the row. */
export const readingIn = (strip: HTMLElement) =>
  strip.querySelector<HTMLElement>('[data-region="text-size-percent"]')
    ?.dataset.changed === "true";

export const boxOf = (strip: HTMLElement) => {
  const { left, width } = sliderIn(strip).getBoundingClientRect();
  return { left: Math.round(left), width: Math.round(width) };
};
