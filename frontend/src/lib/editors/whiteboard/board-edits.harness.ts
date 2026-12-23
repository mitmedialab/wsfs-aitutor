/** What `board-edits.ts`'s tests call. Imported by it as a type only. */
import type { DocEdit } from "../../json/document";
import { planEdit, writtenOver, type BoardChange } from "./board-edits";

const ITEMS = [
  { id: "shape:n", type: "note", x: 0, y: 0, text: "hi" },
  { id: "shape:w", type: "steps", x: 0, y: 300, steps: [{ id: "s1", latex: "2x + 3 = 7" }, { id: "s2", latex: "2x = 10" }] },
  { id: "shape:g", type: "desmos", x: 0, y: 600, expressions: [{ id: "e1", latex: "y=x^2" }] },
];

/** What an edit comes to on a board of a note, worked steps and a graph; or why it comes to nothing. */
export const plan = (edit: DocEdit): BoardChange | string => {
  try {
    return planEdit(edit, ITEMS);
  } catch (reason) {
    return (reason as Error).message;
  }
};

/** What an edit would write over on that board. */
export const writesOver = (edit: DocEdit) => writtenOver([edit], ITEMS);

/** Whether an edit through `__proto__` reached what every object has. */
export const planTouchesEveryObject = () => {
  plan({ op: "set", path: "items[shape:n].__proto__.reached", value: true });
  plan({ op: "add", path: "items[shape:n].__proto__", key: "reached", value: true });
  return "reached" in {};
};
