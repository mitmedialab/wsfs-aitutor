/** What `mathcheck.ts`'s tests call. Imported by `mathcheck.ts` as a type only. */
import { checkStep, checkSteps, readLine } from "./mathcheck";

/** A line read and evaluated at x = 2, y = 3 (x₁ = 5): the number, or why it could not be read. */
export const values = (latex: string): number | string => {
  const outcome = readLine(latex);
  if (!outcome.ok) return outcome.why;
  const value = outcome.line.alternatives[0].parts[0].at({ x: 2, y: 3, x_1: 5 });
  return Math.round(value * 1e9) / 1e9;
};

/** A step's verdict: its mark, and its note up to the first "," or ":" -- the kind of reason, not the numbers. */
export const step = (before: string, now: string): string => {
  const verdict = checkStep(before, now);
  const kind = verdict.note.split(/[,:]/)[0];
  return kind ? `${verdict.mark}: ${kind}` : verdict.mark;
};

/** The marks down a derivation. */
export const marks = (lines: string[]) => checkSteps(lines).map((one) => one?.mark ?? "");
