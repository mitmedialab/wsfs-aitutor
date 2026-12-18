/**
 * What `textsize.svelte.ts`'s tests call, over jsdom's `localStorage`,
 * emptied after every test. Imported by `textsize.svelte.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { TextSize } from "./textsize.svelte";

const clean = () => onTestFinished(() => localStorage.clear());

/** A size set to `to`, read back. Not remembered. */
export const setTo = (to: number) => {
  const size = new TextSize("test", { remember: false });
  size.scale = to;
  return size.scale;
};

/**
 * One panel's size set, then the page "reloaded": what each panel opens at.
 * A value stored by an older, wider range is read back too.
 */
export const reloadSizes = () => {
  clean();
  new TextSize("documents").scale = 1.5;
  localStorage.setItem("wsfs:text-size:assistant", "8");
  localStorage.setItem("wsfs:text-size:explorer", "big");
  return {
    documents: new TextSize("documents").scale,
    assistant: new TextSize("assistant").scale,
    explorer: new TextSize("explorer").scale,
  };
};

/** A browser that refuses to store anything: whether the size still changes. */
export const refuseStorage = () => {
  clean();
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  onTestFinished(() => setItemSpy.mockRestore());
  const size = new TextSize("documents");
  size.scale = 2;
  return { scale: size.scale, percent: size.percent, hasChanged: size.hasChanged };
};
