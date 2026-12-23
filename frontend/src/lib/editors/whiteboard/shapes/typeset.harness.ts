/** What `typeset.ts`'s tests call. Imported by it as a type only. */
import katex from "katex";
import { typeset } from "./typeset";

/** The elements made from LaTeX with markup in it, nested deeper than KaTeX can go; and that KaTeX does throw on it. */
export const tagsWhenTooDeep = () => {
  const latex = `<img src=x onerror=alert(1)>${"{".repeat(200_000)}`;
  let throws = false;
  try {
    katex.renderToString(latex, { throwOnError: false });
  } catch {
    throws = true;
  }
  return { throws, tags: typeset(latex, true).match(/<\w/g)?.length ?? 0 };
};
