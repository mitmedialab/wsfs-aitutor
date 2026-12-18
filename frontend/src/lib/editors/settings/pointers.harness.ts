/**
 * What `pointers.ts`'s type tests call. Test code: imported as a type by the
 * module it tests, and a value only in the test suede.nests generates.
 */
import { project } from "../../json/parse";
import { nodeAt } from "../../json/paths";
import { segmentsOf } from "./pointers";

/** `segmentsOf`, read against one made-up file. */
export const segmentsIn = (path: string) => {
  const projection = project(JSON.stringify({ tags: ["a"], codes: { 7: true } }), "json");
  return segmentsOf(path, (at) => nodeAt(projection, at)?.kind);
};
