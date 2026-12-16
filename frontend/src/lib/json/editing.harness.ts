/** What `editing.ts`'s tests call: its helpers, on values parsed from text. Imported by `editing.ts` as a type only. */
import { converted, freshFor } from "./editing";
import { project, type Kind } from "./parse";

/** The value `text` becomes when its type is changed to `kind`. */
export const convertedFrom = (text: string, kind: Kind) => converted(project(text).root!, kind);

/** What a new item added to the list `text` starts as. */
export const freshIn = (text: string) => freshFor(project(text).root!);
