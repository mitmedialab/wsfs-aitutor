/**
 * The settler a JSON file's panel keeps on its shared text, whether or not
 * the structure is showing: every client holding the file settles it the
 * same way (`settle.ts`), and one that settles only while somebody looks at
 * a tree would leave the people who do not to see `2030`.
 */
import type * as Y from "yjs";

import { project, type Dialect } from "./parse";
import { documentJudge, Settler } from "./settle";

/** A {@link Settler} for a plain JSON file's text, settling on animation frames. `destroy` it when the file closes. */
export const settlerFor = (text: Y.Text, dialect: Dialect, onWrite: () => void) =>
  new Settler(text, {
    judge: (now) => documentJudge(project(now, dialect)),
    onWrite,
    schedule: (callback) => requestAnimationFrame(callback),
  });
