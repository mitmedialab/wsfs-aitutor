/**
 * What every component test's harness module shares.
 *
 * TEST CODE, AND NOTHING ELSE IMPORTS IT AS A VALUE. A component's test
 * snippets take a harness module as a parameter (`h: typeof harness`), which
 * the component imports as a type only; sweater-vest's generated test is the
 * one place it becomes a value, so none of this reaches a build. See
 * `suede.sweater-vest/README.md`.
 */
import type { TestContext } from "vitest";

/** `n` animation frames: what a render, a layout and a paint need to land. */
export const frames = async (n = 2) => {
  for (let at = 0; at < n; at += 1)
    await new Promise<void>((next) => requestAnimationFrame(() => next()));
};

/** Resolves after `milliseconds`, on whatever clock the test is using. */
export const sleep = (milliseconds: number) =>
  new Promise<void>((wake) => setTimeout(wake, milliseconds));

/** Whether this is jsdom, which lays nothing out and applies no stylesheet. */
export const jsdom = () =>
  typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom");

/**
 * Skips the rest of a test that MEASURES -- a box, a computed style, a
 * scroll height -- when it is running somewhere that cannot.
 *
 * Under Vitest the DOM is jsdom: every `getBoundingClientRect()` is zeros and
 * no stylesheet applies, so an assertion that two positions are equal passes
 * for the wrong reason and one about a color asks the wrong page. Such a test
 * is skipped there, SAYING SO, and runs where it means something: on its page
 * in a real browser, which is what `npm run report` opens (see the frontend's
 * README, "Testing").
 */
export const needsRealLayout = (context: TestContext | undefined, why: string) => {
  if (jsdom()) context?.skip(`needs a real browser (npm run report): ${why}`);
};

/**
 * What jsdom lacks and the components here reach for on mount -- dockview and
 * the file tree watch their own size, the chat keeps to its end -- stood in
 * for, under jsdom only.
 *
 * INERT STANDS-INS: an observer that never fires, media that never match. A
 * test that needs either to DO something is a test of layout, and belongs on
 * a page (`needsRealLayout`). These only let a component mount, so the parts
 * of it that are logic can be tested where they can.
 */
if (jsdom()) {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver ??= globalThis.ResizeObserver as never;
  Element.prototype.scrollTo ??= () => undefined;
  globalThis.matchMedia ??= ((media: string) => ({
    matches: false,
    media,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as typeof matchMedia;
}
