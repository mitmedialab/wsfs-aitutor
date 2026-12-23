/** What `fit-answer.ts`'s tests call. Imported as a type only. */
import { fitAnswer } from "./fit-answer";

/** An answer of `length` characters, fitted: how long it is now, and whether it says it was cut. */
export const fitTextOf = (length: number) => {
  const { text } = fitAnswer({ ok: true, text: "x".repeat(length), images: [] });
  return { length: text.length, cut: text.endsWith("…(cut)") };
};
