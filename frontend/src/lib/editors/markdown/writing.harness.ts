/** What `writing.ts`'s tests call. Imported by `writing.ts` as a type only. */
import { toggleMark } from "./writing";

/** `text`, in which `[` and `]` are the selection, with `mark` put on or taken off, and the selection after. */
export const marked = (text: string, mark: string) => {
  const [before = "", selection = "", after = ""] = text.split(/[[\]]/);
  const whole = before + selection + after;
  const change = toggleMark(whole, before.length, before.length + selection.length, mark);
  const next = whole.slice(0, change.from) + change.text + whole.slice(change.to);
  const [start, end] = change.selected;
  return `${next.slice(0, start)}[${next.slice(start, end)}]${next.slice(end)}`;
};
