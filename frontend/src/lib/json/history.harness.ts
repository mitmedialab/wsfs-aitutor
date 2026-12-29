/** What `history.ts`'s tests call. Imported by `history.ts` as a type only. */
import type { DocEdit } from "./document";
import { JsonDocument } from "./document";
import { random } from "./parse.harness";
import { hearAll, openTogether } from "./people.harness";
import { PLAIN_FORMAT } from "./plain";

/** Something typed in the file's text: `typed`, in the place of what `find` is, or before it. */
type Typed = { find: string; typed: string; isBefore?: boolean };

const open = (count: number, initial: string) =>
  openTogether(count, initial, (text) => ({ file: new JsonDocument(text, PLAIN_FORMAT, { settle: false, schedule: () => {} }) }));

type Person = ReturnType<typeof open>[number];

const perform = ({ text, file }: Person, act: DocEdit | Typed) => {
  if ("op" in act) return void file.edit([act]);
  const at = text.toString().indexOf(act.find);
  text.insert(at, act.typed);
  if (!act.isBefore) text.delete(at + act.typed.length, act.find.length);
};

/**
 * One person does something to a file, then somebody else does, and the first
 * takes theirs back: what that answers, and the text. With `isRedone`, they had
 * taken it back before the other one came, and make it again after.
 */
export const takeBackAfter = (initial: string, mine: DocEdit, theirs: (DocEdit | Typed)[], { isRedone = false } = {}) => {
  const all = open(2, initial);
  const [one, other] = all;
  perform(one, mine);
  if (isRedone) one.file.undo();
  hearAll(all);
  for (const act of theirs) perform(other, act);
  hearAll(all);
  const outcome = isRedone ? one.file.redo() : one.file.undo();
  hearAll(all);
  return { done: outcome.ok || outcome.why, text: other.text.toString() };
};

const FILE = '{\n  "name": "lamp",\n  "list": [1, {"x": 5}],\n  "only": [{"y": 6}]\n}\n';

/**
 * One person alone changes a file at random, in the same few places again and
 * again, and goes back and forward through what they did: how often the text
 * wasn't what it had been, letter for letter.
 */
export const backAndForward = (files: number) => {
  let steps = 0;
  let wrong = 0;
  for (let seed = 1; seed <= files; seed++) {
    const next = random(seed);
    const pick = (count: number) => Math.floor(next() * count);
    const [{ text, file }] = open(1, FILE);
    /** The text after each step that is done, and after each that was taken back, the last one last. */
    const done = [text.toString()];
    const undone: string[] = [];
    for (let n = 0; n < 30; n++) {
      const list = ["list", "only"][pick(2)];
      const length = file.node([list])?.children.length ?? 0;
      const kind = next();
      if (kind < 0.5) {
        // One of a kind, so that every change changes the text.
        const value = [100 + n, `word ${n}`, { x: 100 + n }][pick(3)];
        const edits: DocEdit[] = [
          { op: "set", path: "name", value: ["lamp", "a lamp", "lamps"][pick(3)] },
          { op: "insert", path: list, index: pick(length + 1), value },
        ];
        if (length > 0) edits.push({ op: "set", path: `${list}[${pick(length)}]`, value }, { op: "remove", path: `${list}[${pick(length)}]` });
        if (length > 1) edits.push({ op: "move", path: list, from: 0, to: length - 1 });
        file.edit([edits[pick(edits.length)]]);
        if (text.toString() === done.at(-1)) continue;
        done.push(text.toString());
        undone.length = 0;
      } else if (kind < 0.8 && done.length > 1) {
        steps++;
        undone.push(done.pop()!);
        if (!file.undo().ok || text.toString() !== done.at(-1)) wrong++;
      } else if (undone.length > 0) {
        steps++;
        done.push(undone.pop()!);
        if (!file.redo().ok || text.toString() !== done.at(-1)) wrong++;
      }
    }
    file.destroy();
  }
  return { hasTaken: steps > files, wrong };
};
