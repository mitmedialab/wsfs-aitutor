/** What `board-edits.ts`'s tests call. Imported by it as a type only. */
import type { DocEdit } from "../../json/document";
import { planEdit, type BoardChange } from "./board-edits";

/** What an edit comes to on a board of a note, worked steps and a graph; or why it comes to nothing. */
export const plan = (edit: DocEdit): BoardChange | string => {
  try {
    return planEdit(edit, [
      { id: "shape:n", type: "note", x: 0, y: 0, text: "hi" },
      { id: "shape:w", type: "steps", x: 0, y: 300, steps: [{ id: "s1", latex: "2x + 3 = 7" }, { id: "s2", latex: "2x = 10" }] },
      { id: "shape:g", type: "desmos", x: 0, y: 600, expressions: [{ id: "e1", latex: "y=x^2" }] },
    ]);
  } catch (reason) {
    return (reason as Error).message;
  }
};
