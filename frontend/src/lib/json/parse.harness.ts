/** What `parse.ts`'s tests call. Imported by `parse.ts` as a type only. */
import { project, walk, valueOf, type Dialect } from "./parse";

/**
 * The tree as one line per node: its path (`$` for the root), its kind, and
 * flags -- `!` its own syntax is broken, `~` something inside it is, and
 * `(shadowed)`/`(winning)` for duplicate keys.
 */
export const outline = (text: string, dialect: Dialect = "json") =>
  [...walk(project(text, dialect).root)].map(
    (node) =>
      `${["$", ...node.path].join(".")}:${node.kind}` +
      `${node.broken ? "!" : ""}${!node.intact && !node.broken ? "~" : ""}` +
      `${node.duplicate ? `(${node.duplicate})` : ""}`,
  );

export const problemsOf = (text: string, dialect: Dialect = "json") =>
  project(text, dialect).problems.map(({ line, message }) => `line ${line}: ${message}`);

export const valueAt = (text: string) => {
  const root = project(text).root;
  return root === undefined ? "(nothing)" : valueOf(root);
};

const SAMPLES = [
  '{\n  "name": "demo",\n  "tags": ["a", "b"],\n  "nested": {"x": 1, "y": [true, null, 2.5e3]}\n}',
  '[1, "two", {"three": [3]}, [], {}]',
  '{"a": "with \\"escapes\\" and \\u00e9", "b": -0.5}',
];

/** A small deterministic generator, so a failure here can be reproduced. */
export const random = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

/**
 * Every prefix of every sample, and a few hundred random corruptions: the
 * read path must never throw, and every node it calls intact must reparse,
 * on its own, to the value the tree says it holds. That second half is what
 * makes "intact" safe to edit.
 */
export const fuzz = () => {
  const next = random(7);
  const texts: string[] = [];
  for (const sample of SAMPLES) {
    for (let cut = 0; cut <= sample.length; cut++) texts.push(sample.slice(0, cut));
    for (let n = 0; n < 150; n++) {
      const at = Math.floor(next() * sample.length);
      const junk = ['"', ",", "}", "]", "{", ":", "x", " ", "\n", "/"][Math.floor(next() * 10)];
      texts.push(next() < 0.5 ? sample.slice(0, at) + junk + sample.slice(at) : sample.slice(0, at) + sample.slice(at + 1));
    }
  }
  let exceptions = 0;
  let wrong = 0;
  for (const text of texts) {
    try {
      for (const node of walk(project(text).root)) {
        if (!node.intact) continue;
        const own = project(text.slice(node.offset, node.offset + node.length)).root;
        if (own === undefined || JSON.stringify(valueOf(own)) !== JSON.stringify(valueOf(node))) wrong++;
      }
    } catch {
      exceptions++;
    }
  }
  return { checked: texts.length > 500, exceptions, wrong };
};
