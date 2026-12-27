/** What `seed.ts`'s tests call. Imported by it as a type only. */
import { toBase64 } from "../wsfs/bytes";
import { seedOf } from "./seed";

/** A document as it begins, in base64. */
export const encodeSeed = (name: string, text: string) => toBase64(seedOf(name, text));
