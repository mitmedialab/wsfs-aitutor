/** What `compile.ts`'s tests call. Imported by `compile.ts` as a type only. */
import { compile, targetOf, type Action } from "./compile";
import { project, walk, type Dialect, type Json, type Segment } from "./parse";

/** An action without its target, which `edited` finds by path. */
export type Asked =
  | { op: "set"; value: Json }
  | { op: "remove" }
  | { op: "rename"; name: string }
  | { op: "add"; key: string; value: Json }
  | { op: "insert"; index: number; value: Json }
  | { op: "dedupe" };

/**
 * `text` after doing `asked` to the value at `path` -- the `which`th one, for
 * a duplicated key -- or why it was refused.
 */
export const edited = (
  text: string,
  path: Segment[],
  asked: Asked,
  which = 0,
  dialect: Dialect = "json",
): string => {
  const node = [...walk(project(text, dialect).root)].filter(
    (one) => JSON.stringify(one.path) === JSON.stringify(path),
  )[which];
  if (node === undefined) return "(no such node)";
  const result = compile(text, { ...asked, target: targetOf(node) } as Action, dialect);
  return result.ok ? result.after : `refused: ${result.why}`;
};

/** An action aimed at a node that has since moved is refused, not misapplied. */
export const stale = () => {
  const text = '{"a": 1}';
  const node = [...walk(project(text).root)][1];
  const moved = compile(`  ${text}`, { op: "set", target: targetOf(node), value: 2 });
  return moved.ok ? moved.after : `refused: ${moved.why}`;
};

/** How many edits a whole-token change makes, and what they replace. */
export const wholeToken = () => {
  const text = '{"n": 10}';
  const node = [...walk(project(text).root)][1];
  const result = compile(text, { op: "set", target: targetOf(node), value: 19 });
  return result.ok ? result.edits : result.why;
};
