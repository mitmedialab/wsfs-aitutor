/**
 * What `faces.svelte.ts`'s tests call, over jsdom's `localStorage`, emptied
 * after every test. Imported by `faces.svelte.ts` as a type only.
 */
import { onTestFinished, vi } from "vitest";
import { Faces, type Face } from "./faces.svelte";

const clean = () => onTestFinished(() => localStorage.clear());

type Step = Face | "flip" | "narrow" | "wide";

/** What a file shows as it opens, and after each step. */
export const shownThrough = (steps: Step[], remembered?: Face) => {
  clean();
  if (remembered) localStorage.setItem("wsfs:face:markdown", remembered);
  const faces = new Faces("markdown");
  return [
    faces.shown,
    ...steps.map((step) => {
      if (step === "flip") faces.flip();
      else if (step === "narrow" || step === "wide") faces.isNarrow = step === "narrow";
      else faces.choose(step);
      return faces.shown;
    }),
  ];
};

/** A file turned to its preview, another only turned while narrow, and what is opened after. */
export const reopened = () => {
  clean();
  new Faces("markdown").choose("drawn");
  const narrow = new Faces("json");
  narrow.isNarrow = true;
  narrow.choose("drawn");
  localStorage.setItem("wsfs:face:other", "sideways");
  return { same: new Faces("markdown").shown, other: new Faces("json").shown, nonsense: new Faces("other").shown };
};

/** A browser that refuses to store anything still turns. */
export const refuseStorage = () => {
  clean();
  const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError");
  });
  onTestFinished(() => setItemSpy.mockRestore());
  const faces = new Faces("markdown");
  faces.flip();
  return faces.shown;
};
