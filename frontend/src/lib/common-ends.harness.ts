/** What `common-ends.ts`'s tests call: one emoji typed over another, written into a shared text each way the app does. */
import { Doc } from "yjs";
import { characterEdit } from "./json/compile";
import { splice } from "./json/rebase";
import { deltaBetween, editsFor } from "./wsfs/delta";

export const typeEmoji = () => {
  const [before, after] = ["x 😀", "x 😁"];
  const write = (change: { at: number; removedCount: number; insertedText: string }[]) => {
    const text = new Doc().getText();
    text.insert(0, before);
    for (const { at, removedCount, insertedText } of change) {
      text.delete(at, removedCount);
      text.insert(at, insertedText);
    }
    return text.toString();
  };
  const { offset, length, content } = characterEdit(0, before, after);
  return {
    saved: write(
      editsFor(deltaBetween(before, after)).map((edit) =>
        "remove" in edit
          ? { at: edit.at, removedCount: edit.remove, insertedText: "" }
          : { at: edit.at, removedCount: 0, insertedText: edit.insert },
      ),
    ),
    inACard: write([{ at: offset, removedCount: length, insertedText: content }]),
    inAField: write([splice(before, after)]),
  };
};
